// Issue #197 — state management hook for the connector graph, split out to keep
// connector-graph.tsx under 400 LOC and each function under 50 LOC.

import { useState, useEffect, useCallback, useRef } from "react";
import { useRouter } from "next/navigation";
import type { KnowledgeCapsuleId, CapsuleSetId } from "@oscharko-dev/keiko-contracts";
import { createVisibilityPoller } from "@/lib/visibility-poller";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import {
  capsulesForKnowledgePodUi,
  capsuleSetsForKnowledgePodUi,
  fetchCapsules,
  fetchCapsuleSets,
  createCapsule,
  startIndexing,
  cancelIndexing,
  resumeCapsuleLargeDocuments,
  disconnectCapsule,
  deleteCapsule,
  deleteCapsuleSet,
} from "@/lib/local-knowledge-api";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { actionFailure, formatError, runEndedWithoutFailure } from "./format-error";
import { observePodSync, useConnectorSyncFocusRefresh, usePodSyncs } from "./pod-sync";
import type {
  ConnectorGraphProps,
  ConnectorGraphState,
  CapsuleActionResponse,
  LoadStatus,
  RowActionKind,
} from "./connector-graph-types";

function emptyCapsuleSets(): ReturnType<typeof fetchCapsuleSets> {
  return Promise.resolve({ capsuleSets: [] });
}

function useIndexingRefresh(active: boolean, reload: (background: boolean) => Promise<void>): void {
  useEffect(() => {
    if (!active) return;
    const poller = createVisibilityPoller((): void => {
      void reload(true);
    }, 2_000);
    poller.start();
    document.addEventListener("visibilitychange", poller.sync);
    return (): void => {
      poller.stop();
      document.removeEventListener("visibilitychange", poller.sync);
    };
  }, [active, reload]);
}

type Catalog = Pick<ConnectorGraphState, "capsules" | "capsuleSets">;

async function readCatalog(
  fetchPods: typeof fetchCapsules,
  fetchSets: typeof fetchCapsuleSets,
  signal: AbortSignal,
): Promise<Catalog> {
  const options = { includeKnowledgePods: true, signal };
  const [pods, sets] = await Promise.all([fetchPods(options), fetchSets(options)]);
  return {
    capsules: capsulesForKnowledgePodUi(pods),
    capsuleSets: capsuleSetsForKnowledgePodUi(sets),
  };
}

function observeCatalogSync(capsules: Catalog["capsules"]): void {
  for (const pod of capsules) void observePodSync(pod.id, pod.activeSyncJobId);
}

function stillListed(
  removed: ReadonlySet<KnowledgeCapsuleId>,
  capsules: Catalog["capsules"],
): ReadonlySet<KnowledgeCapsuleId> {
  if (removed.size === 0) return removed;
  const present = new Set(capsules.map((pod) => pod.id));
  return new Set([...removed].filter((id) => present.has(id)));
}

interface PodCatalog extends Catalog {
  readonly hideDeleted: (id: KnowledgeCapsuleId) => void;
  readonly accept: (next: Catalog) => void;
}

function usePodCatalog(): PodCatalog {
  // A stale or failed read must not undo a confirmed deletion. Retire the id when a
  // successful snapshot omits the pod so a later catalog restore can show it again.
  const [removedIds, setRemovedIds] = useState<ReadonlySet<KnowledgeCapsuleId>>(() => new Set());
  const [catalog, setCatalog] = useState<Catalog>({ capsules: [], capsuleSets: [] });
  function hideDeleted(id: KnowledgeCapsuleId): void {
    setRemovedIds((previous) => new Set(previous).add(id));
  }
  const accept = useCallback((next: Catalog): void => {
    setCatalog(next);
    setRemovedIds((removed) => stillListed(removed, next.capsules));
  }, []);
  const capsules =
    removedIds.size === 0
      ? catalog.capsules
      : catalog.capsules.filter((pod) => !removedIds.has(pod.id));
  return { ...catalog, capsules, hideDeleted, accept };
}

function useCapsuleLoader(
  fetchCapsulesImpl: typeof fetchCapsules,
  fetchCapsuleSetsImpl: typeof fetchCapsuleSets,
): Catalog &
  Pick<ConnectorGraphState, "loadStatus" | "loadError" | "reload"> & {
    hideDeleted: (id: KnowledgeCapsuleId) => void;
  } {
  const { capsules, capsuleSets, hideDeleted, accept } = usePodCatalog();
  const [loadStatus, setLoadStatus] = useState<LoadStatus>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const active = useRef<AbortController | null>(null);

  const reload = useCallback(
    async (background = false): Promise<void> => {
      // A poll can wait for the next tick. A person's request supersedes any older snapshot.
      if (background && active.current !== null) return;
      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      // Keep the list mounted across reads so a row keeps its focus.
      if (!background) setLoadStatus((current) => (current === "ready" ? current : "loading"));
      try {
        const next = await readCatalog(fetchCapsulesImpl, fetchCapsuleSetsImpl, controller.signal);
        if (controller.signal.aborted) return;
        observeCatalogSync(next.capsules);
        accept(next);
        setLoadStatus("ready");
        // Only a list that was read ends the failure: its notice holds Retry and maybe the focus.
        setLoadError(null);
      } catch (error) {
        if (controller.signal.aborted) return;
        reportPodFailure("catalog load", error);
        setLoadError(formatError(error));
        setLoadStatus("error");
      } finally {
        if (active.current === controller) active.current = null;
      }
    },
    [fetchCapsulesImpl, fetchCapsuleSetsImpl, accept],
  );

  const triggerReload = useCallback((): void => {
    void reload();
  }, [reload]);
  useEffect(() => {
    triggerReload();
    return (): void => active.current?.abort();
  }, [triggerReload]);
  // Interrupted pods also read "indexing". Keep polling so a Continue action can appear.
  useIndexingRefresh(
    capsules.some((capsule) => capsule.lifecycleState === "indexing"),
    reload,
  );
  useConnectorSyncFocusRefresh(triggerReload);
  return { capsuleSets, capsules, hideDeleted, loadStatus, loadError, reload: triggerReload };
}

// The page displays the failure and records it body-free under its correlation id.
function reportPodFailure(what: string, error: unknown): void {
  reportClientDiagnostic(`Knowledge Pod ${what} failed.`, {
    correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

/** The run each pod was last asked to continue. */
type ContinuedRuns = ReadonlyMap<KnowledgeCapsuleId, string>;

/**
 * Pods whose Continue is at work: asked for, and the list still offers the same run. A live run
 * carries no resume id, so the row is free again as soon as the list shows the run or its end.
 */
function continuingPods(
  capsules: Catalog["capsules"],
  continued: ContinuedRuns,
): ReadonlySet<KnowledgeCapsuleId> {
  const waiting = capsules.filter(({ id, latestRun }) => {
    const asked = continued.get(id);
    return asked !== undefined && asked === latestRun?.resumeJobId;
  });
  return new Set(waiting.map((capsule) => capsule.id));
}

function withoutPod<T>(
  previous: ReadonlyMap<KnowledgeCapsuleId, T>,
  id: KnowledgeCapsuleId,
): ReadonlyMap<KnowledgeCapsuleId, T> {
  if (!previous.has(id)) return previous;
  const next = new Map(previous);
  next.delete(id);
  return next;
}

interface CapsuleActionImpls {
  readonly startIndexingImpl: typeof startIndexing;
  readonly cancelIndexingImpl: typeof cancelIndexing;
  readonly resumeCapsuleImpl: typeof resumeCapsuleLargeDocuments;
  readonly disconnectCapsuleImpl: typeof disconnectCapsule;
  readonly deleteCapsuleImpl: typeof deleteCapsule;
}

function useCapsuleActions(
  reload: () => void,
  hideDeleted: (id: KnowledgeCapsuleId) => void,
  impls: CapsuleActionImpls,
  onOpenCapsule: ((id: KnowledgeCapsuleId) => void) | undefined,
): {
  pendingActions: ConnectorGraphState["pendingActions"];
  actionErrors: ConnectorGraphState["actionErrors"];
  clearActionError: ConnectorGraphState["clearActionError"];
  handleStartIndexing: (id: KnowledgeCapsuleId) => void;
  handleCancelIndexing: (id: KnowledgeCapsuleId) => void;
  handleContinue: (id: KnowledgeCapsuleId, resumeJobId: string | undefined) => void;
  handleDisconnect: (id: KnowledgeCapsuleId) => void;
  handleDeleteCapsule: (id: KnowledgeCapsuleId) => void;
  handleOpenHealth: (id: KnowledgeCapsuleId) => void;
  continued: ContinuedRuns;
} {
  const { startIndexingImpl, cancelIndexingImpl, disconnectCapsuleImpl, deleteCapsuleImpl } = impls;
  const [continued, setContinued] = useState<ContinuedRuns>(() => new Map());
  const router = useRouter();
  // The action last asked for on each Pod. A Continue answers only when its run ends.
  const newest = useRef(new Map<KnowledgeCapsuleId, symbol>());

  function claim(id: KnowledgeCapsuleId): symbol {
    const request = Symbol("pod action");
    newest.current.set(id, request);
    return request;
  }

  const [pendingActions, setPendingActions] = useState<ConnectorGraphState["pendingActions"]>(
    () => new Map(),
  );
  const [actionErrors, setActionErrors] = useState<ConnectorGraphState["actionErrors"]>(
    () => new Map(),
  );

  function clearActionError(id: KnowledgeCapsuleId): void {
    setActionErrors((previous) => withoutPod(previous, id));
  }

  function recordActionError(id: KnowledgeCapsuleId, error: unknown): void {
    const failure = actionFailure(error);
    setActionErrors((previous) => new Map(previous).set(id, failure));
  }

  async function runAction(
    id: KnowledgeCapsuleId,
    kind: RowActionKind,
    action: () => Promise<CapsuleActionResponse>,
  ): Promise<void> {
    claim(id);
    setPendingActions((previous) => new Map(previous).set(id, kind));
    clearActionError(id);
    try {
      await action();
      reload();
    } catch (error) {
      if (runEndedWithoutFailure(error)) {
        reload();
        return;
      }
      reportPodFailure(`row action ${kind}`, error);
      recordActionError(id, error);
    } finally {
      setPendingActions((previous) => withoutPod(previous, id));
    }
  }

  function handleStartIndexing(id: KnowledgeCapsuleId): void {
    void runAction(id, "index", () => startIndexingImpl(id));
  }
  function handleCancelIndexing(id: KnowledgeCapsuleId): void {
    void runAction(id, "cancel", () => cancelIndexingImpl(id));
  }
  function handleContinue(id: KnowledgeCapsuleId, resumeJobId: string | undefined): void {
    if (resumeJobId === undefined) {
      // Paused: a cancelled job is finished and cannot be continued by id, so a new run starts for
      // the changed files. Inside it a large document picks up its kept page from its checkpoint.
      handleStartIndexing(id);
      return;
    }
    // Interrupted: the server continues exactly this job from its checkpoint (mode "resume" with
    // resumeJobId). That request answers only when the run ends, so the row waits for the list
    // instead (continuingPods); the 2 s refresh of a processing pod shows the run.
    const request = claim(id);
    clearActionError(id);
    setContinued((previous) => new Map(previous).set(id, resumeJobId));
    impls.resumeCapsuleImpl(id, resumeJobId).then(reload, (error: unknown) => {
      // Refused, failed or paused: if the list still offers the run, it may be continued again.
      setContinued((previous) => withoutPod(previous, id));
      reload();
      if (runEndedWithoutFailure(error)) return;
      reportPodFailure("row action continue", error);
      if (newest.current.get(id) === request) recordActionError(id, error);
    });
    reload();
  }
  function handleDisconnect(id: KnowledgeCapsuleId): void {
    void runAction(id, "disconnect", () => disconnectCapsuleImpl(id));
  }
  function handleDeleteCapsule(id: KnowledgeCapsuleId): void {
    void runAction(id, "delete", async () => {
      const response = await deleteCapsuleImpl(id);
      hideDeleted(id);
      return response;
    });
  }
  function handleOpenHealth(id: KnowledgeCapsuleId): void {
    if (onOpenCapsule !== undefined) {
      onOpenCapsule(id);
      return;
    }
    router.push(`/local-knowledge/capsule?capsuleId=${encodeURIComponent(id)}`);
  }

  return {
    pendingActions,
    actionErrors,
    clearActionError,
    handleStartIndexing,
    handleCancelIndexing,
    handleContinue,
    handleDisconnect,
    handleDeleteCapsule,
    handleOpenHealth,
    continued,
  };
}

// Each collection keeps its own waiting state and failure, so two deletes do not overwrite
// one another.
function useCapsuleSetActions(
  reload: () => void,
  deleteCapsuleSetImpl: typeof deleteCapsuleSet,
): {
  capsuleSetActionBusy: ConnectorGraphState["capsuleSetActionBusy"];
  capsuleSetActionErrors: ConnectorGraphState["capsuleSetActionErrors"];
  clearCapsuleSetActionError: ConnectorGraphState["clearCapsuleSetActionError"];
  handleDeleteCapsuleSet: (id: CapsuleSetId) => void;
} {
  const [busy, setBusy] = useState<ReadonlySet<CapsuleSetId>>(() => new Set());
  const [errors, setErrors] = useState<ReadonlyMap<CapsuleSetId, string>>(() => new Map());

  function clearCapsuleSetActionError(id: CapsuleSetId): void {
    setErrors((previous) => {
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }

  async function runDelete(id: CapsuleSetId): Promise<void> {
    setBusy((previous) => new Set(previous).add(id));
    clearCapsuleSetActionError(id);
    try {
      await deleteCapsuleSetImpl(id);
      reload();
    } catch (error) {
      reportPodFailure("collection delete", error);
      setErrors((previous) => new Map(previous).set(id, formatError(error)));
    } finally {
      setBusy((previous) => new Set([...previous].filter((other) => other !== id)));
    }
  }

  function handleDeleteCapsuleSet(id: CapsuleSetId): void {
    void runDelete(id);
  }

  return {
    capsuleSetActionBusy: busy,
    capsuleSetActionErrors: errors,
    clearCapsuleSetActionError,
    handleDeleteCapsuleSet,
  };
}

function useCapsuleCreate(
  createCapsuleImpl: typeof createCapsule,
  reload: () => void,
): {
  creating: boolean;
  createError: string | null;
  clearCreateError: () => void;
  handleCreateCapsule: (name: string) => Promise<KnowledgeCapsuleId>;
} {
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  async function doCreate(name: string): Promise<KnowledgeCapsuleId> {
    setCreating(true);
    setCreateError(null);
    try {
      const created = await createCapsuleImpl({ displayName: name });
      reload();
      return created.capsule.id;
    } catch (error) {
      setCreateError(formatError(error));
      throw error;
    } finally {
      setCreating(false);
    }
  }

  function clearCreateError(): void {
    setCreateError(null);
  }

  return { creating, createError, clearCreateError, handleCreateCapsule: doCreate };
}

function capsuleActionImpls(props: ConnectorGraphProps): CapsuleActionImpls {
  return {
    startIndexingImpl: props.startIndexingImpl ?? startIndexing,
    cancelIndexingImpl: props.cancelIndexingImpl ?? cancelIndexing,
    resumeCapsuleImpl: props.resumeCapsuleImpl ?? resumeCapsuleLargeDocuments,
    disconnectCapsuleImpl: props.disconnectCapsuleImpl ?? disconnectCapsule,
    deleteCapsuleImpl: props.deleteCapsuleImpl ?? deleteCapsule,
  };
}

export function useConnectorGraph(props: ConnectorGraphProps): ConnectorGraphState {
  const {
    fetchCapsulesImpl = fetchCapsules,
    fetchCapsuleSetsImpl = props.fetchCapsulesImpl === undefined
      ? fetchCapsuleSets
      : emptyCapsuleSets,
    createCapsuleImpl = createCapsule,
    deleteCapsuleSetImpl = deleteCapsuleSet,
    onOpenCapsule,
  } = props;

  const { capsules, capsuleSets, loadStatus, loadError, reload, hideDeleted } = useCapsuleLoader(
    fetchCapsulesImpl,
    fetchCapsuleSetsImpl,
  );
  const syncs = usePodSyncs(reload);
  const {
    pendingActions,
    actionErrors,
    clearActionError,
    handleStartIndexing,
    handleCancelIndexing,
    handleContinue,
    handleDisconnect,
    handleDeleteCapsule,
    handleOpenHealth,
    continued,
  } = useCapsuleActions(reload, hideDeleted, capsuleActionImpls(props), onOpenCapsule);
  const { creating, createError, clearCreateError, handleCreateCapsule } = useCapsuleCreate(
    createCapsuleImpl,
    reload,
  );
  const {
    capsuleSetActionBusy,
    capsuleSetActionErrors,
    clearCapsuleSetActionError,
    handleDeleteCapsuleSet,
  } = useCapsuleSetActions(reload, deleteCapsuleSetImpl);

  return {
    capsules,
    capsuleSets,
    loadStatus,
    loadError,
    pendingActions,
    continuing: continuingPods(capsules, continued),
    actionErrors,
    creating,
    createError,
    reload,
    clearCreateError,
    clearActionError,
    handleStartIndexing,
    handleCancelIndexing,
    handleContinue,
    syncs,
    handleDisconnect,
    handleDeleteCapsule,
    handleOpenHealth,
    handleCreateCapsule,
    capsuleSetActionBusy,
    capsuleSetActionErrors,
    clearCapsuleSetActionError,
    handleDeleteCapsuleSet,
  };
}
