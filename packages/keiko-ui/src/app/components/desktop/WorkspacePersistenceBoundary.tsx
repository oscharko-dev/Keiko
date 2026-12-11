"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { I18nProvider, useTranslate } from "@/lib/i18n";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import {
  WORKSPACE_STORAGE_CHANGED_EVENT,
  WorkspaceStorageScopeContext,
} from "./hooks/workspace-storage";
import { AppBootPlaceholder, APP_BOOT_RECOVERY_HANDOFF_EVENT } from "./AppBootPlaceholder";
import styles from "./AppShellBoundary.module.css";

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
        return (): null => null;
      }),
  { ssr: false, loading: () => null },
);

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

function fetchWorkspaceState(signal: AbortSignal): Promise<Response> {
  return fetch("/api/workspace/state", {
    cache: "no-store",
    credentials: "same-origin",
    headers: { Accept: "application/json" },
    signal,
  });
}

// A paired browser reads at once, so a slow browser inventory never holds the shell. Only a pending
// launcher pairing, or a refusal that the boot may still repair, waits for the shared boot.
async function readWorkspaceStorageId(
  signal: AbortSignal,
  boot: BrowserBoot | undefined,
): Promise<string | undefined> {
  if (boot?.pairingPending() === true) await boot.settled(signal);
  let response = await fetchWorkspaceState(signal);
  if (response.status === 401 && boot !== undefined) {
    await boot.settled(signal);
    signal.throwIfAborted();
    response = await fetchWorkspaceState(signal);
  }
  if (response.status === 401) return undefined;
  if (!response.ok) throw new Error("Workspace layout ownership is unavailable.");
  return workspaceStorageId(await response.json());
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
    const timer = setTimeout(() => controller.abort(), 10_000);
    const correlationId = newClientCorrelationId();
    // Stop the pre-hydration watchdog while the bounded read owns startup.
    window.dispatchEvent(new Event(APP_BOOT_RECOVERY_HANDOFF_EVENT));
    reportClientDiagnostic("Workspace layout ownership lifecycle started.", {
      correlationId,
      composerActivity: "workspace-ownership-started",
    });
    void readWorkspaceStorageId(controller.signal, boot).then(
      (storageId) => {
        clearTimeout(timer);
        if (!stopped)
          setState(storageId === undefined ? { kind: "unpaired" } : { kind: "ready", storageId });
      },
      (error: unknown) => {
        clearTimeout(timer);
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
      clearTimeout(timer);
      controller.abort();
    };
  }, [attempt, boot]);
  const retry = useCallback((): void => {
    setState({ kind: "loading" });
    setAttempt((current) => current + 1);
  }, []);
  useWorkspaceStorageChange(state, retry);
  return { state, retry };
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
