// Issue #197 — state management hook for the connector graph, split out to keep
// connector-graph.tsx under 400 LOC and each function under 50 LOC.

import { useState, useEffect, useCallback } from "react";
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
import { formatError, isRunPausedByPerson } from "./format-error";
import type {
  ConnectorGraphProps,
  ConnectorGraphState,
  CapsuleListEntry,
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
    let pending = false;
    const pull = async (): Promise<void> => {
      if (pending) return;
      pending = true;
      try {
        await reload(true);
      } finally {
        pending = false;
      }
    };
    const poller = createVisibilityPoller((): void => {
      void pull();
    }, 2_000);
    poller.start();
    document.addEventListener("visibilitychange", poller.sync);
    return (): void => {
      poller.stop();
      document.removeEventListener("visibilitychange", poller.sync);
    };
  }, [active, reload]);
}

function useCapsuleLoader(
  fetchCapsulesImpl: typeof fetchCapsules,
  fetchCapsuleSetsImpl: typeof fetchCapsuleSets,
): {
  capsules: readonly CapsuleListEntry[];
  capsuleSets: ConnectorGraphState["capsuleSets"];
  loadStatus: LoadStatus;
  loadError: string | null;
  reload: () => void;
} {
  const [capsules, setCapsules] = useState<readonly CapsuleListEntry[]>([]);
  const [capsuleSets, setCapsuleSets] = useState<ConnectorGraphState["capsuleSets"]>([]);
  const [loadStatus, setLoadStatus] = useState<LoadStatus>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);

  const reload = useCallback(
    async (background = false): Promise<void> => {
      // A list already on screen stays while the next snapshot is in flight (after a delete, a
      // create or a poll): only the first load, or one after a failure, shows "loading".
      if (!background) setLoadStatus((current) => (current === "ready" ? current : "loading"));
      setLoadError(null);
      try {
        const [capsuleResponse, capsuleSetResponse] = await Promise.all([
          fetchCapsulesImpl({ includeKnowledgePods: true }),
          fetchCapsuleSetsImpl({ includeKnowledgePods: true }),
        ]);
        setCapsules(capsulesForKnowledgePodUi(capsuleResponse));
        setCapsuleSets(capsuleSetsForKnowledgePodUi(capsuleSetResponse));
        setLoadStatus("ready");
      } catch (error) {
        reportClientDiagnostic("Knowledge Pod catalog load failed.", {
          correlationId: correlationIdOf(error),
          errorKind: bffRequestErrorKind(error),
          errorEvidence: clientErrorEvidence(error),
        });
        setLoadError(formatError(error));
        setLoadStatus("error");
      }
    },
    [fetchCapsulesImpl, fetchCapsuleSetsImpl],
  );

  useEffect(() => {
    void reload();
  }, [reload]);
  // Interrupted pods also read "indexing"; the refresh keeps running for them so a Continue shows.
  useIndexingRefresh(
    capsules.some((capsule) => capsule.lifecycleState === "indexing"),
    reload,
  );

  // Wrap the async callback in a void-returning function so that callers typed
  // as `() => void` (button onClick, useConnectorGraph return) never receive a
  // Promise — satisfying @typescript-eslint/no-misused-promises.
  function triggerReload(): void {
    void reload();
  }

  return { capsules, capsuleSets, loadStatus, loadError, reload: triggerReload };
}

// A failed row action is shown on the page and recorded body-free under its correlation id.
function reportRowActionFailure(what: string, error: unknown): void {
  reportClientDiagnostic(`Knowledge Pod ${what} failed.`, {
    correlationId: correlationIdOf(error) ?? newClientCorrelationId(),
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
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
  impls: CapsuleActionImpls,
  onOpenCapsule: ((id: KnowledgeCapsuleId) => void) | undefined,
): {
  actionBusy: KnowledgeCapsuleId | null;
  actionKind: RowActionKind | null;
  actionError: string | null;
  clearActionError: () => void;
  handleStartIndexing: (id: KnowledgeCapsuleId) => void;
  handleCancelIndexing: (id: KnowledgeCapsuleId) => void;
  handleContinue: (id: KnowledgeCapsuleId, resumeJobId: string | undefined) => void;
  handleDisconnect: (id: KnowledgeCapsuleId) => void;
  handleDeleteCapsule: (id: KnowledgeCapsuleId) => void;
  handleOpenHealth: (id: KnowledgeCapsuleId) => void;
  removedIds: ReadonlySet<KnowledgeCapsuleId>;
} {
  const { startIndexingImpl, cancelIndexingImpl, disconnectCapsuleImpl, deleteCapsuleImpl } = impls;
  // Pods the server confirmed deleted. They leave the list at once instead of standing there,
  // back at "Ready", until the reload after the delete answers (ids are never reused).
  const [removedIds, setRemovedIds] = useState<ReadonlySet<KnowledgeCapsuleId>>(() => new Set());
  const router = useRouter();
  const [actionBusy, setActionBusy] = useState<KnowledgeCapsuleId | null>(null);
  // Tracked alongside the busy id so the row can swap the triggered button's
  // label to "Indexing…" / "Cancelling…" / "Disconnecting…" — matching the
  // detail page's busy feedback (uiux-fix F048, C233).
  const [actionKind, setActionKind] = useState<RowActionKind | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  async function runAction(
    id: KnowledgeCapsuleId,
    kind: RowActionKind,
    action: () => Promise<CapsuleActionResponse>,
  ): Promise<void> {
    setActionBusy(id);
    setActionKind(kind);
    setActionError(null);
    try {
      await action();
      reload();
    } catch (error) {
      if (isRunPausedByPerson(error)) {
        reload();
        return;
      }
      reportRowActionFailure(`row action ${kind}`, error);
      setActionError(formatError(error));
    } finally {
      setActionBusy(null);
      setActionKind(null);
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
    // resumeJobId). That request answers only when the run ends, so the row does not wait for it;
    // the 2 s refresh of a processing pod shows the run.
    setActionError(null);
    impls.resumeCapsuleImpl(id, resumeJobId).then(reload, (error: unknown) => {
      reload();
      if (isRunPausedByPerson(error)) return;
      reportRowActionFailure("row action continue", error);
      setActionError(formatError(error));
    });
    reload();
  }
  function handleDisconnect(id: KnowledgeCapsuleId): void {
    void runAction(id, "disconnect", () => disconnectCapsuleImpl(id));
  }
  function handleDeleteCapsule(id: KnowledgeCapsuleId): void {
    void runAction(id, "delete", async () => {
      const response = await deleteCapsuleImpl(id);
      setRemovedIds((previous) => new Set(previous).add(id));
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

  // Error banners need an explicit dismiss — previously they stuck around
  // until the next action replaced them (uiux-fix F032, C230).
  function clearActionError(): void {
    setActionError(null);
  }

  return {
    actionBusy,
    actionKind,
    actionError,
    clearActionError,
    handleStartIndexing,
    handleCancelIndexing,
    handleContinue,
    handleDisconnect,
    handleDeleteCapsule,
    handleOpenHealth,
    removedIds,
  };
}

function useCapsuleSetActions(
  reload: () => void,
  deleteCapsuleSetImpl: typeof deleteCapsuleSet,
): {
  capsuleSetActionBusy: CapsuleSetId | null;
  capsuleSetActionError: string | null;
  clearCapsuleSetActionError: () => void;
  handleDeleteCapsuleSet: (id: CapsuleSetId) => void;
} {
  const [capsuleSetActionBusy, setCapsuleSetActionBusy] = useState<CapsuleSetId | null>(null);
  const [capsuleSetActionError, setCapsuleSetActionError] = useState<string | null>(null);

  async function runDelete(id: CapsuleSetId): Promise<void> {
    setCapsuleSetActionBusy(id);
    setCapsuleSetActionError(null);
    try {
      await deleteCapsuleSetImpl(id);
      reload();
    } catch (error) {
      reportRowActionFailure("collection delete", error);
      setCapsuleSetActionError(formatError(error));
    } finally {
      setCapsuleSetActionBusy(null);
    }
  }

  function handleDeleteCapsuleSet(id: CapsuleSetId): void {
    void runDelete(id);
  }

  function clearCapsuleSetActionError(): void {
    setCapsuleSetActionError(null);
  }

  return {
    capsuleSetActionBusy,
    capsuleSetActionError,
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

  const { capsules, capsuleSets, loadStatus, loadError, reload } = useCapsuleLoader(
    fetchCapsulesImpl,
    fetchCapsuleSetsImpl,
  );
  const {
    actionBusy,
    actionKind,
    actionError,
    clearActionError,
    handleStartIndexing,
    handleCancelIndexing,
    handleContinue,
    handleDisconnect,
    handleDeleteCapsule,
    handleOpenHealth,
    removedIds,
  } = useCapsuleActions(reload, capsuleActionImpls(props), onOpenCapsule);
  const { creating, createError, clearCreateError, handleCreateCapsule } = useCapsuleCreate(
    createCapsuleImpl,
    reload,
  );
  const {
    capsuleSetActionBusy,
    capsuleSetActionError,
    clearCapsuleSetActionError,
    handleDeleteCapsuleSet,
  } = useCapsuleSetActions(reload, deleteCapsuleSetImpl);

  return {
    capsules: removedIds.size === 0 ? capsules : capsules.filter((c) => !removedIds.has(c.id)),
    capsuleSets,
    loadStatus,
    loadError,
    actionBusy,
    actionKind,
    actionError,
    creating,
    createError,
    reload,
    clearCreateError,
    clearActionError,
    handleStartIndexing,
    handleCancelIndexing,
    handleContinue,
    handleDisconnect,
    handleDeleteCapsule,
    handleOpenHealth,
    handleCreateCapsule,
    capsuleSetActionBusy,
    capsuleSetActionError,
    clearCapsuleSetActionError,
    handleDeleteCapsuleSet,
  };
}
