// Issue #198 — state management hook for the capsule detail view.
// Split from capsule-detail.tsx to keep both files under the 400-LOC budget.

import { useState, useEffect, useCallback, useRef } from "react";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { fetchCapsuleDetail } from "@/lib/local-knowledge-api";
import type { CapsuleDetail } from "@/lib/local-knowledge-api";
import { formatError } from "../format-error";
import { beginPodSelectionEvidence } from "../pod-selection-evidence";
import { observePodSync, useConnectorSyncFocusRefresh } from "../pod-sync";

type DetailLoadStatus = "loading" | "ready" | "error";
type DetailLoad = "foreground" | "refresh" | "poll";
type EvidenceSettlement = ReturnType<typeof beginPodSelectionEvidence>;
type FinishReplacement = (nextData: CapsuleDetail | null) => boolean;

interface DetailWork {
  readonly settleEvidence: EvidenceSettlement;
}

interface DetailScope {
  readonly capsuleId: KnowledgeCapsuleId;
  pending: DetailWork | null;
  ready: boolean;
  focusRefreshPending: boolean;
}

export interface CapsuleDetailState {
  readonly data: CapsuleDetail | null;
  readonly loadStatus: DetailLoadStatus;
  readonly loadError: string | null;
  /** A failed keep-view re-read: the page stays on its last data and shows this inline. */
  readonly refreshError: string | null;
  readonly reload: () => void;
  /** Re-reads the pod without swapping the page for its loading state; a failure stays visible. */
  readonly refresh: () => void;
  /** Begins a snapshot-producing mutation; its completion reports whether it still owns the view. */
  readonly beginReplacement: () => FinishReplacement;
}

const settleQuietly = (): void => {
  // Background reads have no selection evidence.
};

function beginWork(scope: DetailScope, quiet: boolean): DetailWork {
  scope.pending?.settleEvidence("stale");
  const work = { settleEvidence: quiet ? settleQuietly : beginPodSelectionEvidence() };
  scope.pending = work;
  return work;
}

function startRead(
  scope: DetailScope | null,
  capsuleId: KnowledgeCapsuleId,
  requested: DetailLoad,
): { readonly scope: DetailScope; readonly mode: DetailLoad; readonly work: DetailWork } | null {
  if (scope?.capsuleId !== capsuleId) return null;
  // Quiet polling can follow the active snapshot, but never displace a user's request.
  if (requested === "poll" && scope.pending !== null) return null;
  const mode = requested === "refresh" && !scope.ready ? "foreground" : requested;
  return { scope, mode, work: beginWork(scope, mode === "poll") };
}

function finishCurrentWork(
  current: DetailScope | null,
  scope: DetailScope,
  work: DetailWork,
): boolean {
  if (current !== scope || scope.pending !== work) return false;
  scope.pending = null;
  return true;
}

function takeFocusRefresh(active: DetailScope | null, scope: DetailScope): boolean {
  if (active !== scope || scope.pending !== null || !scope.focusRefreshPending) return false;
  scope.focusRefreshPending = false;
  return true;
}

export function useCapsuleDetail(
  capsuleId: KnowledgeCapsuleId,
  fetchImpl: typeof fetchCapsuleDetail = fetchCapsuleDetail,
): CapsuleDetailState {
  const [data, setData] = useState<CapsuleDetail | null>(null);
  const [loadStatus, setLoadStatus] = useState<DetailLoadStatus>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const activeScope = useRef<DetailScope | null>(null);

  // A keep-view re-read keeps the pod on screen (a connect just succeeded, say) and says so inline;
  // a quiet poll stays silent; any other load replaces the page with its error.
  const settleFailure = useCallback((error: unknown, mode: DetailLoad, work: DetailWork): void => {
    if (mode === "poll") return;
    if (mode === "refresh") {
      setRefreshError(formatError(error));
    } else {
      setLoadError(formatError(error));
      setLoadStatus("error");
    }
    work.settleEvidence("failed");
  }, []);

  const load = useCallback(
    async function readDetail(requested: DetailLoad = "foreground"): Promise<void> {
      const read = startRead(activeScope.current, capsuleId, requested);
      if (read === null) return;
      const { scope, mode, work } = read;
      if (capsuleId === "") {
        scope.pending = null;
        setData(null);
        setLoadError("No Knowledge Pod selected.");
        setLoadStatus("error");
        work.settleEvidence("unavailable");
        return;
      }
      if (mode === "foreground") {
        scope.ready = false;
        setLoadStatus("loading");
        setLoadError(null);
        setRefreshError(null);
      }
      try {
        const result = await fetchImpl(capsuleId);
        if (!finishCurrentWork(activeScope.current, scope, work)) return;
        scope.ready = true;
        setData(result);
        setRefreshError(null);
        setLoadStatus("ready");
        work.settleEvidence("applied");
      } catch (error) {
        if (!finishCurrentWork(activeScope.current, scope, work)) return;
        settleFailure(error, mode, work);
      } finally {
        if (takeFocusRefresh(activeScope.current, scope)) void readDetail("poll");
      }
    },
    [capsuleId, fetchImpl, settleFailure],
  );

  useEffect(() => {
    const scope: DetailScope = {
      capsuleId,
      pending: null,
      ready: false,
      focusRefreshPending: false,
    };
    activeScope.current = scope;
    void load();
    return (): void => {
      if (activeScope.current === scope) activeScope.current = null;
      scope.pending?.settleEvidence("cancelled");
    };
  }, [capsuleId, load]);

  useEffect(() => {
    const latestJob = data?.indexingJobs[0];
    const isActive =
      data?.capsule.lifecycleState === "indexing" ||
      latestJob?.status === "queued" ||
      latestJob?.status === "running";
    if (!isActive) return;
    // GEN-PERF-RENDER-005 — pause the 2s poll while the tab is hidden (it kept
    // fetching every 2s in a background tab for the whole job, which can run for
    // minutes on large ingestion). Resume with an immediate catch-up on return to
    // visible so a job that finished while hidden reflects promptly.
    let timer: number | null = null;
    const isHidden = (): boolean =>
      typeof document !== "undefined" && document.visibilityState === "hidden";
    const startPolling = (): void => {
      if (timer !== null) return;
      timer = window.setInterval(() => {
        void load("poll");
      }, 2_000);
    };
    const stopPolling = (): void => {
      if (timer === null) return;
      window.clearInterval(timer);
      timer = null;
    };
    const sync = (): void => {
      if (isHidden()) {
        stopPolling();
      } else {
        void load("poll");
        startPolling();
      }
    };
    if (!isHidden()) startPolling();
    document.addEventListener("visibilitychange", sync);
    return (): void => {
      stopPolling();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [data?.capsule.lifecycleState, data?.indexingJobs, load]);

  useEffect(() => {
    if (data?.capsule.id === capsuleId) void observePodSync(capsuleId, data.activeSyncJobId);
  }, [capsuleId, data]);

  useConnectorSyncFocusRefresh(() => {
    const scope = activeScope.current;
    if (scope === null) return;
    if (scope.pending !== null) scope.focusRefreshPending = true;
    else void load("poll");
  });

  function reload(): void {
    void load();
  }

  function refresh(): void {
    void load("refresh");
  }

  const replacementScope = activeScope.current;
  function beginReplacement(): FinishReplacement {
    if (
      replacementScope === null ||
      activeScope.current !== replacementScope ||
      replacementScope.capsuleId !== capsuleId ||
      !replacementScope.ready
    ) {
      return () => false;
    }
    const work = beginWork(replacementScope, false);
    return (nextData): boolean => {
      if (!finishCurrentWork(activeScope.current, replacementScope, work)) return false;
      try {
        if (nextData === null) {
          work.settleEvidence("failed");
          return true;
        }
        if (nextData.capsule.id !== capsuleId) {
          work.settleEvidence("stale");
          return false;
        }
        setData(nextData);
        work.settleEvidence("applied");
        return true;
      } finally {
        if (takeFocusRefresh(activeScope.current, replacementScope)) void load("poll");
      }
    };
  }

  return { data, loadStatus, loadError, refreshError, reload, refresh, beginReplacement };
}
