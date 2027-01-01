// The chat's Knowledge Pod catalog: unfiltered names and states, bounded self-healing while a bound
// pod is not ready, retryable failures, and body-free diagnostics (1.1.13 "Indexed in the panel,
// unavailable in the chat").

import { deferred } from "@/app/memoriaviva/components/__tests__/test-support";
import { act, renderHook } from "@testing-library/react";
import { useCodingWorkbenchKnowledgePods } from "./widgets/coding-workbench/useCodingWorkbenchKnowledgePods";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CapsuleSetId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { LOCAL_KNOWLEDGE_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge";
import {
  resolveKnowledgePodModelUsePolicy,
  standardPodModelUsePolicy,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { translateOptionalWidget as translate } from "@/lib/optional-widget-i18n";
import { recordResponseCorrelationId } from "@/lib/bff-correlation";
import { notifyCodingAppSessionChanged } from "@/lib/coding-app-session-client";
import {
  deleteCapsule,
  deleteCapsuleSet,
  fetchCapsules,
  fetchCapsuleSets,
  type CapsuleListEntry,
  type CapsulesResponse,
} from "@/lib/local-knowledge-api";
import type { ChatLocalKnowledgeScope } from "@/lib/types";
import {
  KNOWLEDGE_CATALOG_RECOVERY_DELAYS_MS,
  KNOWLEDGE_CATALOG_REQUEST_TIMEOUT_MS,
  KNOWLEDGE_CATALOG_TTL_MS,
  boundScopeAvailability,
  boundScopesNeedRecovery,
  capsuleNameWithState,
  clearKnowledgeCatalogCacheForTests,
  isReadyCapsule,
  isReadyCapsuleSet,
  loadKnowledgeCatalog,
  markKnowledgeCatalogStale,
  useKnowledgeCatalog,
  type KnowledgeCatalogSnapshot,
} from "./knowledge-catalog";

vi.mock("@/lib/local-knowledge-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/local-knowledge-api")>();
  return {
    ...actual,
    fetchCapsules: vi.fn(),
    fetchCapsuleSets: vi.fn(),
  };
});

const fetchCapsulesMock = vi.mocked(fetchCapsules);
const fetchCapsuleSetsMock = vi.mocked(fetchCapsuleSets);

interface CapturedDiagnostic {
  readonly message: string;
  readonly meta: ClientDiagnosticMeta | undefined;
}
let diagnostics: CapturedDiagnostic[] = [];

type WireCapsule = CapsulesResponse["capsules"][number];

function wireCapsule(
  id: string,
  displayName: string,
  lifecycleState: WireCapsule["lifecycleState"],
): WireCapsule {
  return {
    id: id as KnowledgeCapsuleId,
    displayName,
    lifecycleState,
    sourceCount: 1,
    updatedAt: 1,
  };
}

const REPROCESSED: NonNullable<CapsuleListEntry["knowledgePod"]> = {
  readiness: "indexing",
  reindexRecommended: false,
  queryEmbeddingAllowed: true,
  answersWhileIndexing: true,
};

function processedAgain(id: string): CapsuleListEntry {
  return { ...wireCapsule(id, "Again", "indexing"), knowledgePod: REPROCESSED };
}

function capsuleScope(id: string): ChatLocalKnowledgeScope {
  return { kind: "capsule", capsuleId: id as KnowledgeCapsuleId, connectedAtMs: 1 };
}

const t = (
  key: Parameters<typeof translate>[1],
  values?: Parameters<typeof translate>[2],
): string => translate("en", key, values);

beforeEach(() => {
  clearKnowledgeCatalogCacheForTests();
  fetchCapsulesMock.mockReset();
  fetchCapsulesMock.mockResolvedValue({ capsules: [] });
  fetchCapsuleSetsMock.mockReset();
  fetchCapsuleSetsMock.mockResolvedValue({ capsuleSets: [] });
  diagnostics = [];
  setClientDiagnosticWriter((message, meta) => {
    diagnostics.push({ message, meta });
  });
});

afterEach(() => {
  resetClientDiagnosticWriter();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function flush(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function setVisibility(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

const readyPod = wireCapsule("cap-current", "Current Pod", "ready");
const readyPodResponse: CapsulesResponse = {
  capsules: [readyPod],
  knowledgePods: [
    {
      schemaVersion: "1",
      id: readyPod.id,
      kind: "pod",
      displayName: readyPod.displayName,
      tags: [],
      readiness: "ready",
      counts: {
        capsuleCount: 1,
        sourceCount: 1,
        documentCount: 1,
        chunkCount: 1,
        vectorCount: 0,
      },
      sourceKinds: [],
      retrieval: {
        lexicalIndex: true,
        vectorIndex: false,
        hybridGrounding: false,
        crossSpaceScoreMixing: false,
      },
      privacy: {
        localFirst: true,
        modelOpen: true,
        rawContentExposed: false,
        privatePathsExposed: false,
        evidenceMode: "counts-hashes-and-status",
        storageLocation: "local-runtime-state",
      },
      governance: {
        locationKind: "local",
        sealingPosture: "local-store-policy",
        policyPosture: "not-declared",
        managedServiceDependency: false,
      },
      modelUsePolicy: resolveKnowledgePodModelUsePolicy(standardPodModelUsePolicy()),
      compatibility: {
        backingKind: "knowledge-capsule",
        capsuleIds: [readyPod.id],
        sourceIds: [],
        localKnowledgeSchemaVersion: LOCAL_KNOWLEDGE_SCHEMA_VERSION,
        migrationRequired: false,
        persistedStateRenamed: false,
      },
      updatedAt: 1,
      degradationReasons: [],
    },
  ],
};

it("refreshes open chats after deletion, even while the old catalog is fresh", async () => {
  fetchCapsulesMock.mockResolvedValueOnce(readyPodResponse);
  await loadKnowledgeCatalog();
  const chat = renderHook(() => useKnowledgeCatalog([capsuleScope(readyPod.id)]));
  const other = renderHook(() => useKnowledgeCatalog([capsuleScope(readyPod.id)]));
  expect(chat.result.current.capsules).toHaveLength(1);
  const request = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ ok: true })));
  vi.stubGlobal("fetch", request);
  try {
    await act(async () => {
      await deleteCapsule(readyPod.id);
    });
    expect(chat.result.current.capsules).toEqual([]);
    expect(other.result.current.capsules).toEqual([]);
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
    expect(diagnostics.some(({ meta }) => meta?.knowledgeCatalog?.missingCount === 1)).toBe(true);
    await act(async () => {
      await deleteCapsuleSet("s1" as CapsuleSetId);
    });
    expect(fetchCapsuleSetsMock).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(diagnostics)).not.toContain(readyPod.displayName);
    expect(JSON.stringify(diagnostics)).not.toContain(readyPod.id);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("blocks a new Workbench pick while a sibling refreshes and after the Pod is removed", async () => {
  fetchCapsulesMock.mockResolvedValueOnce(readyPodResponse);
  await loadKnowledgeCatalog();
  const first = renderHook(() => useCodingWorkbenchKnowledgePods());
  const sibling = renderHook(() => useCodingWorkbenchKnowledgePods());
  const id = "capsule:cap-current";
  act(() => first.result.current.menu.onToggle(id, true));
  expect(first.result.current.knowledgeScopes).toHaveLength(1);
  const listing = deferred<CapsulesResponse>();
  fetchCapsulesMock.mockReturnValueOnce(listing.promise);
  act(() => first.result.current.reload());
  const oldToggle = sibling.result.current.menu.onToggle;
  act(() => {
    first.result.current.reload();
    oldToggle(id, true);
  });
  expect(sibling.result.current.menu.loading).toBe(true);
  expect(sibling.result.current.knowledgeScopes).toBeUndefined();
  expect(first.result.current.knowledgeScopes).toHaveLength(1);
  await act(async () => listing.resolve({ capsules: [] }));
  expect(sibling.result.current.menu.pods).toEqual([]);
  act(() => oldToggle(id, true));
  expect(sibling.result.current.knowledgeScopes).toBeUndefined();
});

it("keeps a failed refresh authoritative after clock rollback and without a rejection reason", async () => {
  vi.useFakeTimers();
  fetchCapsulesMock.mockResolvedValueOnce(readyPodResponse);
  await loadKnowledgeCatalog();
  const { result } = renderHook(() => useCodingWorkbenchKnowledgePods());
  vi.setSystemTime(Date.now() - 1_000);
  fetchCapsulesMock.mockRejectedValueOnce(undefined);
  await act(async () => result.current.reload());
  expect(result.current.menu.failed).toBe(true);
  expect(result.current.menu.pods).toHaveLength(1);
  act(() => result.current.menu.onToggle("capsule:cap-current", true));
  expect(result.current.knowledgeScopes).toBeUndefined();
});

describe("loadKnowledgeCatalog", () => {
  it("keeps every lifecycle state so a bound pod keeps its name and state", async () => {
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [
        wireCapsule("cap-ready", "Ready pod", "ready"),
        wireCapsule("cap-indexing", "Indexing pod", "indexing"),
        wireCapsule("cap-error", "Failed pod", "error"),
      ],
    });

    const snapshot = await loadKnowledgeCatalog();

    expect(snapshot.capsules.map((capsule) => capsule.lifecycleState)).toEqual([
      "ready",
      "indexing",
      "error",
    ]);
    expect(snapshot.loadError).toBeNull();
  });

  it("shares one request between simultaneous callers", async () => {
    await Promise.all([loadKnowledgeCatalog(), loadKnowledgeCatalog(), loadKnowledgeCatalog(0)]);

    expect(fetchCapsulesMock).toHaveBeenCalledTimes(1);
  });

  it("reuses a young snapshot and reads again when the caller demands a younger one", async () => {
    vi.useFakeTimers();
    await loadKnowledgeCatalog();
    vi.setSystemTime(Date.now() + 6_000);

    await loadKnowledgeCatalog();
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(1);

    await loadKnowledgeCatalog(5_000);
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + KNOWLEDGE_CATALOG_TTL_MS);
    await loadKnowledgeCatalog();
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(3);
  });

  it("reads again after a pod was marked stale, even inside the TTL or with a load in flight", async () => {
    await loadKnowledgeCatalog();
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(1);

    markKnowledgeCatalogStale();
    await loadKnowledgeCatalog();
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);

    const inFlight = loadKnowledgeCatalog(0);
    markKnowledgeCatalogStale();
    await Promise.all([inFlight, loadKnowledgeCatalog()]);
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(4);
  });

  it("reports a failed load body-free and returns it as an error, not an empty catalog", async () => {
    fetchCapsulesMock.mockRejectedValueOnce(new Error("secret /Users/alice/private/pod.db"));

    const snapshot = await loadKnowledgeCatalog();

    expect(snapshot.loadError).toBeInstanceOf(Error);
    expect(snapshot.capsules).toEqual([]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toBe("Keiko knowledge catalog load failed (list=capsules).");
    expect(diagnostics[0]?.meta?.errorKind).toBeDefined();
    expect(JSON.stringify(diagnostics)).not.toContain("alice");
  });

  it("reports both failed lists instead of stopping at the capsule failure", async () => {
    fetchCapsulesMock.mockRejectedValueOnce(new Error("capsules down"));
    fetchCapsuleSetsMock.mockRejectedValueOnce(new Error("sets down"));

    const snapshot = await loadKnowledgeCatalog();

    expect(snapshot.loadError).toBeInstanceOf(Error);
    expect(diagnostics.map((entry) => entry.message)).toEqual([
      "Keiko knowledge catalog load failed (list=capsules).",
      "Keiko knowledge catalog load failed (list=capsule-sets).",
    ]);
  });

  it("returns a load error for a capsule response without capsules instead of rejecting", async () => {
    const malformed = {} as CapsulesResponse;
    // What the BFF fetch scaffold records for a parsed 200 body (PR #3678 review).
    recordResponseCorrelationId(malformed, "catalog-original-request");
    fetchCapsulesMock.mockResolvedValueOnce(malformed);

    const snapshot = await loadKnowledgeCatalog();

    expect(snapshot.loadError).toBeInstanceOf(TypeError);
    expect(snapshot.capsules).toEqual([]);
    expect(snapshot.loadedAt).toBeGreaterThan(0);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toBe("Keiko knowledge catalog load failed (list=capsules).");
    expect(diagnostics[0]?.meta?.errorKind).toBe("validation-failed");
    expect(diagnostics[0]?.meta?.correlationId).toBe("catalog-original-request");
  });

  it("returns a load error when a list request throws before it returns a promise", async () => {
    fetchCapsulesMock.mockImplementationOnce(() => {
      throw new Error("request could not be built");
    });

    const snapshot = await loadKnowledgeCatalog();

    expect(snapshot.loadError).toBeInstanceOf(Error);
    expect(snapshot.capsules).toEqual([]);
    expect(snapshot.loadedAt).toBeGreaterThan(0);
    expect(diagnostics.map((entry) => entry.message)).toEqual([
      "Keiko knowledge catalog load failed (list=catalog).",
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain("could not be built");
  });

  it("keeps the capsules when only the capsule-set response is malformed", async () => {
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [wireCapsule("cap-1", "Ready pod", "ready")],
    });
    fetchCapsuleSetsMock.mockResolvedValueOnce({} as Awaited<ReturnType<typeof fetchCapsuleSets>>);

    const snapshot = await loadKnowledgeCatalog();

    expect(snapshot.capsules.map((capsule) => capsule.displayName)).toEqual(["Ready pod"]);
    expect(snapshot.capsuleSets).toEqual([]);
    expect(snapshot.loadError).toBeInstanceOf(TypeError);
    expect(diagnostics.map((entry) => entry.message)).toEqual([
      "Keiko knowledge catalog load failed (list=capsule-sets).",
    ]);
    expect(diagnostics[0]?.meta?.errorKind).toBe("validation-failed");
  });

  it("does not let a request that started before a clear repopulate the cache", async () => {
    let release: (value: CapsulesResponse) => void = () => undefined;
    fetchCapsulesMock.mockReturnValueOnce(
      new Promise<CapsulesResponse>((resolve) => {
        release = resolve;
      }),
    );
    const stale = loadKnowledgeCatalog();
    clearKnowledgeCatalogCacheForTests();
    release({ capsules: [wireCapsule("cap-old", "Old", "ready")] });
    await stale;

    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [] });
    const fresh = await loadKnowledgeCatalog();

    expect(fresh.capsules).toEqual([]);
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
  });
});

describe("boundScopeAvailability", () => {
  const snapshot: KnowledgeCatalogSnapshot = {
    capsules: [
      wireCapsule("cap-ready", "Ready", "ready"),
      wireCapsule("cap-indexing", "Processing", "indexing"),
    ] as readonly CapsuleListEntry[],
    capsuleSets: [],
    loadError: null,
    loadedAt: 1,
  };

  it("counts missing and not-ready bound sources", () => {
    expect(
      boundScopeAvailability(
        [capsuleScope("cap-ready"), capsuleScope("cap-indexing"), capsuleScope("cap-gone")],
        snapshot,
      ),
    ).toEqual({ bound: 3, missing: 1, notReady: 1, processedAgain: 0 });
  });

  it("keeps re-reading a pod that answers while it is processed again, without calling it unusable", () => {
    const again: KnowledgeCatalogSnapshot = {
      ...snapshot,
      capsules: [processedAgain("cap-again")],
    };
    const availability = boundScopeAvailability([capsuleScope("cap-again")], again);
    expect(availability).toEqual({ bound: 1, missing: 0, notReady: 0, processedAgain: 1 });
    expect(boundScopesNeedRecovery(availability, again)).toBe(true);
  });

  it("claims nothing before the first load or without a bound source", () => {
    expect(
      boundScopeAvailability([capsuleScope("cap-gone")], { ...snapshot, loadedAt: 0 }),
    ).toEqual({ bound: 0, missing: 0, notReady: 0, processedAgain: 0 });
    expect(boundScopeAvailability([], snapshot)).toEqual({
      bound: 0,
      missing: 0,
      notReady: 0,
      processedAgain: 0,
    });
  });

  it("needs recovery for a not-ready or missing source or a failed load, never for a ready one", () => {
    const ready = boundScopeAvailability([capsuleScope("cap-ready")], snapshot);
    expect(boundScopesNeedRecovery(ready, snapshot)).toBe(false);
    expect(boundScopesNeedRecovery(ready, { ...snapshot, loadError: new Error("x") })).toBe(true);
    const indexing = boundScopeAvailability([capsuleScope("cap-indexing")], snapshot);
    expect(boundScopesNeedRecovery(indexing, snapshot)).toBe(true);
    const none = boundScopeAvailability([], snapshot);
    expect(boundScopesNeedRecovery(none, { ...snapshot, loadError: new Error("x") })).toBe(false);
  });
});

describe("which sources can be asked", () => {
  it("offers a pod and a collection that keep answering while they are processed again", () => {
    expect(isReadyCapsule(processedAgain("cap-again"))).toBe(true);
    expect(isReadyCapsule(wireCapsule("cap-first", "First run", "indexing"))).toBe(false);
    const set = { id: "set-1" as never, displayName: "Set", capsuleCount: 2, composedAt: 1 };
    expect(isReadyCapsuleSet({ ...set, knowledgePod: REPROCESSED })).toBe(true);
    const { answersWhileIndexing: _answers, ...firstRun } = REPROCESSED;
    void _answers;
    expect(isReadyCapsuleSet({ ...set, knowledgePod: firstRun })).toBe(false);
    expect(isReadyCapsuleSet({ ...set, capsuleCount: 0, knowledgePod: REPROCESSED })).toBe(false);
  });
});

it("withholds a ready pod whose current summary reports no documents", () => {
  const pod = wireCapsule("empty", "Empty folder", "ready");
  expect(isReadyCapsule({ ...pod, sourceCount: 0 })).toBe(false);
  const counts = {
    capsuleCount: 1,
    sourceCount: 1,
    documentCount: 0,
    chunkCount: 0,
    vectorCount: 0,
  };
  const entry = { ...pod, knowledgePod: { ...REPROCESSED, readiness: "ready" as const, counts } };
  expect(isReadyCapsule(entry)).toBe(false);
  expect(
    isReadyCapsule({
      ...entry,
      knowledgePod: { ...entry.knowledgePod, counts: { ...counts, documentCount: 1 } },
    }),
  ).toBe(true);
});

describe("a pod left on an earlier search model", () => {
  const leftBehind = (state: WireCapsule["lifecycleState"]): CapsuleListEntry => ({
    ...wireCapsule("cap-left", "Left", state),
    knowledgePod: { ...REPROCESSED, embeddingCompatibilityStatus: "incompatible" },
  });

  it("is not offered and says that it needs processing", () => {
    expect(isReadyCapsule(leftBehind("ready"))).toBe(false);
    expect(isReadyCapsule(leftBehind("indexing"))).toBe(false);
    expect(capsuleNameWithState(leftBehind("ready"), t)).toBe("Left (needs processing)");
  });
});

describe("capsuleNameWithState", () => {
  it("names a ready pod bare and any other pod with its real state", () => {
    const entry = (state: WireCapsule["lifecycleState"]): CapsuleListEntry =>
      wireCapsule("cap-1", "test", state) as CapsuleListEntry;

    expect(capsuleNameWithState(entry("ready"), t)).toBe("test");
    expect(capsuleNameWithState(entry("indexing"), t)).toBe("test (processing)");
    expect(capsuleNameWithState(entry("error"), t)).toBe("test (failed)");
    expect(capsuleNameWithState(entry("stale"), t)).toBe("test (needs processing)");
    const latestRun = { status: "failed", lastErrorCode: "SEARCH_MODEL_CHANGED" } as never;
    expect(capsuleNameWithState({ ...entry("error"), latestRun }, t)).toBe(
      "test (needs processing)",
    );
    expect(capsuleNameWithState(entry("draft"), t)).toBe("test (not processed)");
    expect(capsuleNameWithState(entry("deleting"), t)).toBe("test (deleting)");
    expect(capsuleNameWithState(entry("indexing"), t, (name) => `Knowledge Pod: ${name}`)).toBe(
      "Knowledge Pod: test (processing)",
    );
  });
});

describe("useKnowledgeCatalog recovery", () => {
  it("re-reads a not-ready bound pod on a backoff and stops once it is ready", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock
      .mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "test", "indexing")] })
      .mockResolvedValue({ capsules: [wireCapsule("cap-1", "test", "ready")] });
    const scopes = [capsuleScope("cap-1")];
    const { result } = renderHook(() => useKnowledgeCatalog(scopes));
    await flush();
    expect(result.current.capsules[0]?.lifecycleState).toBe("indexing");
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(1);

    await advance(KNOWLEDGE_CATALOG_RECOVERY_DELAYS_MS[0] ?? 0);

    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
    expect(result.current.capsules[0]?.lifecycleState).toBe("ready");
    expect(result.current.loading).toBe(false);

    await advance(10 * 60_000 - (KNOWLEDGE_CATALOG_RECOVERY_DELAYS_MS[0] ?? 0));
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
  });

  it("is bounded: a pod that never becomes ready stops being re-read", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValue({ capsules: [wireCapsule("cap-1", "test", "error")] });
    const scopes = [capsuleScope("cap-1")];
    renderHook(() => useKnowledgeCatalog(scopes));
    await flush();

    await advance(60 * 60_000);

    expect(fetchCapsulesMock).toHaveBeenCalledTimes(
      1 + KNOWLEDGE_CATALOG_RECOVERY_DELAYS_MS.length,
    );
  });

  it("does not poll when every bound source is ready or nothing is bound", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValue({ capsules: [wireCapsule("cap-1", "test", "ready")] });
    const bound = [capsuleScope("cap-1")];
    renderHook(() => useKnowledgeCatalog(bound));
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    renderHook(() => useKnowledgeCatalog(unbound));
    await flush();

    await advance(10 * 60_000);

    expect(fetchCapsulesMock).toHaveBeenCalledTimes(1);
  });

  it("does not poll while the page is hidden and restarts when it becomes visible", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValue({ capsules: [wireCapsule("cap-1", "test", "indexing")] });
    const scopes = [capsuleScope("cap-1")];
    renderHook(() => useKnowledgeCatalog(scopes));
    await flush();
    setVisibility("hidden");
    try {
      await advance(10 * 60_000);
      expect(fetchCapsulesMock).toHaveBeenCalledTimes(1);

      setVisibility("visible");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
    } finally {
      setVisibility("visible");
    }
  });

  it("re-reads on focus only once the snapshot is older than the TTL", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValue({ capsules: [wireCapsule("cap-1", "test", "ready")] });
    const scopes = [capsuleScope("cap-1")];
    renderHook(() => useKnowledgeCatalog(scopes));
    await flush();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(1);

    await advance(KNOWLEDGE_CATALOG_TTL_MS);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the last good snapshot when a background re-read fails", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock
      .mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "test", "indexing")] })
      .mockRejectedValue(new Error("gateway restarting"));
    const scopes = [capsuleScope("cap-1")];
    const { result } = renderHook(() => useKnowledgeCatalog(scopes));
    await flush();

    await advance(KNOWLEDGE_CATALOG_RECOVERY_DELAYS_MS[0] ?? 0);

    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
    expect(result.current.capsules[0]?.displayName).toBe("test");
    expect(result.current.loadError).toBeNull();
    expect(diagnostics.some((entry) => entry.message.includes("load failed"))).toBe(true);
  });

  it("surfaces a failed deliberate refresh as an error and clears it while retrying", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock
      .mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "test", "ready")] })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "test", "ready")] });
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();

    await act(async () => {
      result.current.refresh();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.loadError).toBeInstanceOf(Error);
    expect(result.current.capsules).toEqual([]);

    act(() => {
      result.current.refresh();
    });
    expect(result.current.loading).toBe(true);
    expect(result.current.loadError).toBeNull();
    await flush();
    expect(result.current.loadError).toBeNull();
    expect(result.current.capsules).toHaveLength(1);
  });

  it("reuses a young mount-time answer on the first picker open only", async () => {
    vi.useFakeTimers();
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();

    await act(async () => {
      result.current.refreshOnPickerOpen();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      result.current.refreshOnPickerOpen();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
  });

  it("refreshes on the first picker open when the mount-time answer has aged", async () => {
    vi.useFakeTimers();
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();
    await advance(6_000);

    await act(async () => {
      result.current.refreshOnPickerOpen();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
  });
});

describe("useKnowledgeCatalog refresh keeps the last good snapshot", () => {
  it("keeps the known pods while a foreground refresh is pending", async () => {
    vi.useFakeTimers();
    let settle: (response: CapsulesResponse) => void = () => undefined;
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "test", "ready")] });
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();
    fetchCapsulesMock.mockReturnValueOnce(
      new Promise<CapsulesResponse>((resolve) => {
        settle = resolve;
      }),
    );

    act(() => {
      result.current.refresh();
    });

    expect(result.current.loading).toBe(true);
    expect(result.current.refreshing).toBe(true);
    expect(result.current.capsules.map((capsule) => capsule.displayName)).toEqual(["test"]);

    await act(async () => {
      settle({ capsules: [wireCapsule("cap-2", "fresh", "ready")] });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.loading).toBe(false);
    expect(result.current.refreshing).toBe(false);
    expect(result.current.capsules.map((capsule) => capsule.displayName)).toEqual(["fresh"]);
  });

  it("has nothing to keep during the first load or after a failed load", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockRejectedValueOnce(new Error("offline"));
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    expect(result.current.loading).toBe(true);
    expect(result.current.refreshing).toBe(false);
    await flush();
    expect(result.current.loadError).toBeInstanceOf(Error);

    act(() => {
      result.current.refresh();
    });
    expect(result.current.loading).toBe(true);
    expect(result.current.refreshing).toBe(false);
    await flush();
  });

  it("reports a slow refresh as typed closed evidence with no pod data", async () => {
    vi.useFakeTimers();
    let settle: (response: CapsulesResponse) => void = () => undefined;
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [wireCapsule("cap-1", "secret", "ready")],
    });
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();
    fetchCapsulesMock.mockReturnValueOnce(
      new Promise<CapsulesResponse>((resolve) => {
        settle = resolve;
      }),
    );
    act(() => {
      result.current.refresh();
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
      settle({ capsules: [wireCapsule("cap-1", "secret", "ready")] });
      await vi.advanceTimersByTimeAsync(0);
    });

    const reports = diagnostics.filter(
      (entry) => entry.meta?.knowledgeCatalogRefresh !== undefined,
    );
    expect(reports).toHaveLength(1);
    expect(reports[0]?.meta?.knowledgeCatalogRefresh).toEqual({
      outcome: "ok",
      duration: "5s-10s",
    });
    expect(reports[0]?.meta?.correlationId).toEqual(expect.any(String));
    expect(JSON.stringify(reports)).not.toContain("secret");
  });

  it("reports the slow request a later refresh superseded", async () => {
    vi.useFakeTimers();
    const settlers: ((response: CapsulesResponse) => void)[] = [];
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "test", "ready")] });
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();
    fetchCapsulesMock.mockReturnValueOnce(
      new Promise<CapsulesResponse>((resolve) => {
        settlers.push(resolve);
      }),
    );
    act(() => {
      result.current.refresh();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    // The person reopens the picker: a newer foreground refresh replaces the pending one.
    act(() => {
      result.current.refresh();
    });
    await act(async () => {
      settlers[0]?.({ capsules: [wireCapsule("cap-1", "test", "ready")] });
      await vi.advanceTimersByTimeAsync(0);
    });

    const outcomes = diagnostics
      .map((entry) => entry.meta?.knowledgeCatalogRefresh)
      .filter((report) => report !== undefined);
    expect(outcomes).toContainEqual({ outcome: "superseded", duration: "1s-5s" });
  });

  it("stays silent for a refresh that answers promptly", async () => {
    vi.useFakeTimers();
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();
    await act(async () => {
      result.current.refresh();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(diagnostics.some((entry) => entry.meta?.knowledgeCatalogRefresh !== undefined)).toBe(
      false,
    );
  });
});

// #4371: a catalog read that never answers must not leave the picker waiting or poisoned: the request
// is bounded and aborted, a pending load older than that bound is never joined, and the known pods
// stay selectable from the snapshot while a later open retries.
describe("useKnowledgeCatalog bounded request", () => {
  // A request the server never answers; it ends only when its signal aborts.
  function heldRequest(): Promise<CapsulesResponse> {
    return new Promise<CapsulesResponse>((_resolve, reject) => {
      const signal = fetchCapsulesMock.mock.calls.at(-1)?.[0]?.signal;
      signal?.addEventListener("abort", () => {
        reject(signal.reason as Error);
      });
    });
  }

  it("aborts a held refresh at its bound and keeps the known pods selectable", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "known", "ready")] });
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();
    fetchCapsulesMock.mockImplementationOnce(() => heldRequest());

    act(() => {
      result.current.refresh();
    });
    expect(result.current.refreshing).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(KNOWLEDGE_CATALOG_REQUEST_TIMEOUT_MS - 1);
    });
    expect(result.current.refreshing).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });

    // The refresh state ends, the snapshot stays, and nothing is shown as a hard failure.
    expect(result.current.loading).toBe(false);
    expect(result.current.refreshing).toBe(false);
    expect(result.current.loadError).toBeNull();
    expect(result.current.capsules.map((capsule) => capsule.displayName)).toEqual(["known"]);
    const reports = diagnostics.map((entry) => entry.meta?.knowledgeCatalogRefresh);
    expect(reports).toContainEqual({ outcome: "failed", duration: "10s-plus" });
  });

  it("retries on the next open after a refresh timed out, without a reload", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "known", "ready")] });
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();
    fetchCapsulesMock.mockImplementationOnce(() => heldRequest());
    act(() => {
      result.current.refresh();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(KNOWLEDGE_CATALOG_REQUEST_TIMEOUT_MS);
    });
    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [wireCapsule("cap-1", "known", "ready"), wireCapsule("cap-2", "later", "ready")],
    });

    await act(async () => {
      result.current.refreshOnPickerOpen();
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(result.current.capsules.map((capsule) => capsule.displayName)).toEqual([
      "known",
      "later",
    ]);
    expect(result.current.loadError).toBeNull();
  });

  it("never joins a pending load older than the bound", async () => {
    vi.useFakeTimers();
    // A transport that ignores its abort: the request never settles by itself.
    fetchCapsulesMock.mockImplementationOnce(() => new Promise<CapsulesResponse>(() => undefined));
    void loadKnowledgeCatalog(0);
    await vi.advanceTimersByTimeAsync(KNOWLEDGE_CATALOG_REQUEST_TIMEOUT_MS + 1);
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "fresh", "ready")] });

    const snapshot = await loadKnowledgeCatalog(0);

    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
    expect(snapshot.loadError).toBeNull();
    expect(snapshot.capsules.map((capsule) => capsule.displayName)).toEqual(["fresh"]);
  });

  it("keeps the newer list when an older load answers after it", async () => {
    vi.useFakeTimers();
    const older = deferred<CapsulesResponse>();
    fetchCapsulesMock.mockReturnValueOnce(older.promise);
    const superseded = loadKnowledgeCatalog(0);
    // The clock jumps, as after a sleep: the older load is too old to be joined and still open.
    vi.setSystemTime(Date.now() + KNOWLEDGE_CATALOG_REQUEST_TIMEOUT_MS);
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "new", "ready")] });
    await loadKnowledgeCatalog(0);
    older.resolve({ capsules: [wireCapsule("cap-1", "old", "ready")] });
    // Whoever still waited for the older load gets the newer list too.
    const answered = await superseded;
    expect(answered.capsules.map((capsule) => capsule.displayName)).toEqual(["new"]);
    const kept = await loadKnowledgeCatalog();
    expect(kept.capsules.map((capsule) => capsule.displayName)).toEqual(["new"]);
  });

  it("lets whoever waits for an older load wait for the newer one that is still running", async () => {
    vi.useFakeTimers();
    const older = deferred<CapsulesResponse>();
    const newer = deferred<CapsulesResponse>();
    fetchCapsulesMock.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const superseded = loadKnowledgeCatalog(0);
    vi.setSystemTime(Date.now() + KNOWLEDGE_CATALOG_REQUEST_TIMEOUT_MS);
    void loadKnowledgeCatalog(0);
    older.resolve({ capsules: [wireCapsule("cap-1", "old", "ready")] });
    await vi.advanceTimersByTimeAsync(0);
    newer.resolve({ capsules: [wireCapsule("cap-1", "new", "ready")] });
    const answered = await superseded;
    expect(answered.capsules.map((capsule) => capsule.displayName)).toEqual(["new"]);
  });

  it("still joins a young pending load, so windows share one request", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockImplementationOnce(() => new Promise<CapsulesResponse>(() => undefined));
    void loadKnowledgeCatalog(0);
    await vi.advanceTimersByTimeAsync(KNOWLEDGE_CATALOG_REQUEST_TIMEOUT_MS - 1);

    void loadKnowledgeCatalog(0);

    expect(fetchCapsulesMock).toHaveBeenCalledTimes(1);
  });

  it("ends a first load that never answers as a retryable timeout", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockImplementationOnce(() => heldRequest());
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(KNOWLEDGE_CATALOG_REQUEST_TIMEOUT_MS);
    });

    expect(result.current.loading).toBe(false);
    expect(result.current.loadError).toBeInstanceOf(DOMException);
    expect(diagnostics.some((entry) => entry.message.includes("load failed"))).toBe(true);
  });
});

// #4371: a NEW chat must not start from an empty, disabled picker because the shared cache is older
// than its freshness window: the known pods are offered at once and refreshed in the background.
describe("useKnowledgeCatalog seeds from an aged cache", () => {
  it("offers the known pods at once from a cache older than its freshness window", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "known", "ready")] });
    await loadKnowledgeCatalog();
    await vi.advanceTimersByTimeAsync(KNOWLEDGE_CATALOG_TTL_MS + 1);
    let settle: (response: CapsulesResponse) => void = () => undefined;
    fetchCapsulesMock.mockReturnValueOnce(
      new Promise<CapsulesResponse>((resolve) => {
        settle = resolve;
      }),
    );
    const unbound: readonly ChatLocalKnowledgeScope[] = [];

    const { result } = renderHook(() => useKnowledgeCatalog(unbound));

    // Before the refresh answers: selectable, not loading.
    expect(result.current.loading).toBe(false);
    expect(result.current.capsules.map((capsule) => capsule.displayName)).toEqual(["known"]);
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      settle({
        capsules: [wireCapsule("cap-1", "known", "ready"), wireCapsule("cap-2", "new", "ready")],
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.capsules.map((capsule) => capsule.displayName)).toEqual(["known", "new"]);
  });

  it("lets the known pods win over a failure cached a moment ago and shows it as the refresh state", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [wireCapsule("cap-1", "known", "ready")] });
    await loadKnowledgeCatalog();
    await vi.advanceTimersByTimeAsync(KNOWLEDGE_CATALOG_TTL_MS + 1);
    fetchCapsulesMock.mockRejectedValueOnce(new Error("offline"));
    await loadKnowledgeCatalog();
    let settle: (response: CapsulesResponse) => void = () => undefined;
    fetchCapsulesMock.mockReturnValueOnce(
      new Promise<CapsulesResponse>((resolve) => {
        settle = resolve;
      }),
    );
    const unbound: readonly ChatLocalKnowledgeScope[] = [];

    const { result } = renderHook(() => useKnowledgeCatalog(unbound));

    // The failure is the refresh state; the pods the person already has stay on offer.
    expect(result.current.capsules.map((capsule) => capsule.displayName)).toEqual(["known"]);
    expect(result.current.loadError).toBeNull();
    expect(result.current.loading).toBe(true);
    expect(result.current.refreshing).toBe(true);
    await act(async () => {
      settle({ capsules: [wireCapsule("cap-1", "known", "ready")] });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.refreshing).toBe(false);
  });

  // A chat opened with Use in chat right after processing starts from the list read during it.
  it.each([
    ["is processed", wireCapsule("cap-1", "known", "indexing")],
    [
      "is on an earlier search model",
      {
        ...wireCapsule("cap-1", "known", "ready"),
        knowledgePod: { ...REPROCESSED, embeddingCompatibilityStatus: "incompatible" as const },
      },
    ],
  ])(
    "does not repeat as current that a pod %s until the list is read again",
    async (_state, pod) => {
      vi.useFakeTimers();
      fetchCapsulesMock.mockResolvedValueOnce({ capsules: [pod] });
      await loadKnowledgeCatalog();
      let settle: (response: CapsulesResponse) => void = () => undefined;
      fetchCapsulesMock.mockReturnValueOnce(
        new Promise<CapsulesResponse>((resolve) => {
          settle = resolve;
        }),
      );
      const bound: readonly ChatLocalKnowledgeScope[] = [capsuleScope("cap-1")];

      const { result } = renderHook(() => useKnowledgeCatalog(bound));
      const label = (): string =>
        result.current.capsules.map((capsule) => capsuleNameWithState(capsule, t)).join();

      // Known by name at once, its state open; the list is read without waiting for the backoff.
      expect(label()).toBe("known");
      expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
      await act(async () => {
        settle({ capsules: [wireCapsule("cap-1", "known", "indexing")] });
        await vi.advanceTimersByTimeAsync(0);
      });
      // Read just now, it really is being processed, and says so.
      expect(label()).toBe("known (processing)");
    },
  );

  it("does not seed from a failed cached snapshot", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockRejectedValueOnce(new Error("offline"));
    await loadKnowledgeCatalog();
    await vi.advanceTimersByTimeAsync(KNOWLEDGE_CATALOG_TTL_MS + 1);
    const unbound: readonly ChatLocalKnowledgeScope[] = [];

    const { result } = renderHook(() => useKnowledgeCatalog(unbound));

    expect(result.current.loading).toBe(true);
    expect(result.current.capsules).toEqual([]);
    await flush();
  });
});

// #4371: a new session or a new server process must not be offered the previous server's pods.
describe("useKnowledgeCatalog across a lost or replaced session", () => {
  it("forgets cached rows even when the last chat closed before pairing", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValueOnce(readyPodResponse);
    await loadKnowledgeCatalog();
    notifyCodingAppSessionChanged();

    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    expect(result.current.capsules).toEqual([]);
    await flush();
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
  });

  it("drops the previous server's pods and reads the list again", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValueOnce({ capsules: [wireCapsule("cap-old", "old", "ready")] });
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();
    expect(result.current.capsules.map((capsule) => capsule.displayName)).toEqual(["old"]);
    let settle: (response: CapsulesResponse) => void = () => undefined;
    fetchCapsulesMock.mockReturnValueOnce(
      new Promise<CapsulesResponse>((resolve) => {
        settle = resolve;
      }),
    );

    act(() => {
      notifyCodingAppSessionChanged();
    });

    expect(result.current.capsules).toEqual([]);
    expect(result.current.loading).toBe(true);
    // A window opened meanwhile is not seeded from the dropped snapshot either.
    const second = renderHook(() => useKnowledgeCatalog(unbound));
    expect(second.result.current.capsules).toEqual([]);
    await act(async () => {
      settle({ capsules: [wireCapsule("cap-new", "new", "ready")] });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.capsules.map((capsule) => capsule.displayName)).toEqual(["new"]);
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
  });
});

describe("markKnowledgeCatalogStale with an open Workbench", () => {
  it("withdraws the shown rows at once and lets the Workbench follow the new read", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValue({ capsules: [wireCapsule("cap-1", "Specs", "ready")] });
    const { result } = renderHook(() => useCodingWorkbenchKnowledgePods());
    await flush();
    const oldPick = result.current.menu.onToggle;
    const read = deferred<CapsulesResponse>();
    fetchCapsulesMock.mockReturnValue(read.promise);
    act(() => {
      markKnowledgeCatalogStale();
      oldPick("capsule:cap-1", true);
    });
    expect(result.current.menu.loading).toBe(true);
    expect(result.current.menu.pods.map((pod) => pod.name)).toEqual(["Specs"]);
    expect(result.current.knowledgeScopes).toBeUndefined();
    await act(async () => {
      read.resolve({ capsules: [wireCapsule("cap-1", "Specs", "indexing")] });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.menu.loading).toBe(false);
    expect(result.current.menu.pods.map((pod) => pod.ready)).toEqual([false]);
    expect(fetchCapsulesMock).toHaveBeenCalledTimes(2);
  });

  it("lists the Pods of a first read whose sets failed, and still admits no pick", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValue({ capsules: [wireCapsule("cap-1", "Specs", "ready")] });
    fetchCapsuleSetsMock.mockRejectedValueOnce(new Error("synthetic set list failure"));
    const { result } = renderHook(() => useCodingWorkbenchKnowledgePods());
    await flush();
    expect(result.current.menu.failed).toBe(true);
    expect(result.current.menu.pods.map((pod) => pod.name)).toEqual(["Specs"]);
    act(() => result.current.menu.onToggle("capsule:cap-1", true));
    expect(result.current.knowledgeScopes).toBeUndefined();
  });

  it("reads nothing while no Workbench shows the list", () => {
    markKnowledgeCatalogStale();
    expect(fetchCapsulesMock).not.toHaveBeenCalled();
  });
});

describe("useKnowledgeCatalog malformed response", () => {
  it("settles loading with a retryable error when the catalog response is malformed", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValueOnce({} as CapsulesResponse);
    const unbound: readonly ChatLocalKnowledgeScope[] = [];

    const { result } = renderHook(() => useKnowledgeCatalog(unbound));
    await flush();

    expect(result.current.loading).toBe(false);
    expect(result.current.loadError).toBeInstanceOf(TypeError);

    fetchCapsulesMock.mockResolvedValueOnce({
      capsules: [wireCapsule("cap-1", "Recovered", "ready")],
    });
    act(() => {
      result.current.refresh();
    });
    await flush();

    expect(result.current.loading).toBe(false);
    expect(result.current.loadError).toBeNull();
    expect(result.current.capsules.map((capsule) => capsule.displayName)).toEqual(["Recovered"]);
  });
});

describe("useKnowledgeCatalog diagnostics", () => {
  it("reports the availability picture once, with counts only", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValue({
      capsules: [wireCapsule("cap-1", "Customer contracts", "indexing")],
    });
    const scopes = [capsuleScope("cap-1")];
    renderHook(() => useKnowledgeCatalog(scopes));
    await flush();

    // Recovery re-reads the same picture twice more: still one line.
    await advance(KNOWLEDGE_CATALOG_RECOVERY_DELAYS_MS[0] ?? 0);
    await advance(KNOWLEDGE_CATALOG_RECOVERY_DELAYS_MS[1] ?? 0);

    const lines = diagnostics.filter((entry) => entry.message.includes("offers no usable pod"));
    expect(lines).toHaveLength(1);
    expect(lines[0]?.message).toBe("Keiko knowledge catalog offers no usable pod.");
    // PR #3678 review: the counts travel as structured evidence — the server reduces the message
    // to a digest, so counts inside it never reached the Activity Log.
    expect(lines[0]?.meta?.knowledgeCatalog).toEqual({
      podCount: 1,
      readyPodCount: 0,
      setCount: 0,
      boundCount: 1,
      missingCount: 0,
      notReadyCount: 1,
    });
    expect(JSON.stringify(diagnostics)).not.toContain("Customer");
    expect(JSON.stringify(diagnostics)).not.toContain("cap-1");
  });

  it("reports a recurrence of the same picture after a healthy interval", async () => {
    vi.useFakeTimers();
    fetchCapsulesMock.mockResolvedValue({
      capsules: [wireCapsule("cap-1", "test", "indexing")],
    });
    const scopes = [capsuleScope("cap-1")];
    const { result } = renderHook(() => useKnowledgeCatalog(scopes));
    await flush();
    const usableLines = (): number =>
      diagnostics.filter((entry) => entry.message.includes("offers no usable pod")).length;
    expect(usableLines()).toBe(1);

    fetchCapsulesMock.mockResolvedValue({ capsules: [wireCapsule("cap-1", "test", "ready")] });
    act(() => {
      result.current.refresh();
    });
    await flush();
    expect(result.current.capsules[0]?.lifecycleState).toBe("ready");
    expect(usableLines()).toBe(1);

    // The same counts as the first episode: a new episode, not a repeat of the old one.
    fetchCapsulesMock.mockResolvedValue({ capsules: [wireCapsule("cap-1", "test", "indexing")] });
    act(() => {
      result.current.refresh();
    });
    await flush();
    expect(result.current.capsules[0]?.lifecycleState).toBe("indexing");
    expect(usableLines()).toBe(2);
  });

  it("stays silent for a fresh installation with no pods and for ready pods", async () => {
    vi.useFakeTimers();
    const unbound: readonly ChatLocalKnowledgeScope[] = [];
    renderHook(() => useKnowledgeCatalog(unbound));
    await flush();
    expect(diagnostics).toEqual([]);

    clearKnowledgeCatalogCacheForTests();
    fetchCapsulesMock.mockResolvedValue({ capsules: [wireCapsule("cap-1", "test", "ready")] });
    const bound = [capsuleScope("cap-1")];
    renderHook(() => useKnowledgeCatalog(bound));
    await flush();
    expect(diagnostics).toEqual([]);
  });
});

describe("capsuleNameWithState for a run a restart cut off", () => {
  const t = ((key: string, values?: Record<string, string>) =>
    values === undefined ? key : `${values.label ?? ""} (${values.state ?? ""})`) as Parameters<
    typeof capsuleNameWithState
  >[1];

  it("says interrupted, not processing", () => {
    const cutOff = {
      ...wireCapsule("cap-cut", "Cut off", "indexing"),
      latestRun: {
        status: "running" as const,
        startedAt: 1,
        totalDocuments: 1,
        processedDocuments: 0,
        failedDocuments: 0,
        skippedDocuments: 0,
        resumeJobId: "job-2",
        resumableDocuments: 1,
      },
    };
    expect(capsuleNameWithState(cutOff, t)).toBe("Cut off (chat.grounding.state.interrupted)");
  });
});
