// Connector-backed Knowledge Pod sink tests (Issue #2242, Epic #2238, ADR-0128 D5).
//
// Hermetic and network-free: items arrive as normalized content (the shape the sync lane hands
// over), the parser registry and chunker are REAL, the embedding adapter is deterministic, and
// the store is a fresh temp SQLite file. Proves the sink end to end: create shell → apply →
// retrieval with page-title citations and provider click-through links → re-sync diff with
// indexing-call-count evidence → removals leave the index → degradation and redaction.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenAIEmbeddingOutcome } from "@oscharko-dev/keiko-model-gateway";
import type {
  DocumentId,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import { DEFAULT_ATLASSIAN_SYNC_BOUNDS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { DEFAULT_EMBEDDING, freshStore } from "./_support.js";
import {
  applyConnectorSyncRun,
  readIndexedConnectorItemKeys,
  createConnectorPodShell,
  recordUnappliedConnectorSyncRun,
  type ConnectorPodIndexingDeps,
  type ConnectorSyncContentItem,
  type ConnectorSyncRunInput,
} from "./connector-pod.js";
import { readConnectorItemFingerprints } from "./connector-item-fingerprints.js";
import {
  readConnectorSourceMetadata,
  resolveConnectorCitationTarget,
} from "./connector-source-metadata.js";
import { buildKnowledgePodSummary } from "./knowledge-pods.js";
import { capsuleCanAnswer } from "./capsule-answerability.js";
import {
  getCapsule,
  updateCapsuleEmbeddingModelIdentity,
  updateCapsuleState,
} from "./capsule-lifecycle.js";
import type { KnowledgeLogEvent } from "./knowledge-log.js";
import { holdPodForIndexing, waitUntilPodIsIdle } from "./indexing/active-runs.js";
import { inPodRefreshTurn } from "./indexing/pod-refresh-turn.js";
import { listCapsuleSources, removeSourceFromCapsule } from "./source-lifecycle.js";
import { createDefaultParserRegistry } from "./parsers/index.js";
import { runLocalKnowledgeRetrieval } from "./retrieval/_support.js";
import { scriptedAdapter } from "./testing.js";
import type { KnowledgeStore } from "./store.js";

const CAPSULE_ID = "cap-connector" as KnowledgeCapsuleId;
const SOURCE_ID = "src-connector" as KnowledgeSourceId;
const CONNECTOR_ID = "cred-abc123";
const BASE_URL = "https://tenant.example";

let store: KnowledgeStore;
let cleanup: () => void;

beforeEach(() => {
  const fresh = freshStore();
  store = fresh.store;
  cleanup = fresh.cleanup;
});

afterEach(() => {
  cleanup();
});

const CONSTANT_VECTOR = new Float32Array(DEFAULT_EMBEDDING.vectorDimensions).fill(1);

interface CountingAdapter {
  readonly adapter: ReturnType<typeof scriptedAdapter>;
  readonly calls: () => number;
}

function countingAdapter(): CountingAdapter {
  let calls = 0;
  const adapter = scriptedAdapter({
    identity: DEFAULT_EMBEDDING,
    responder: (): OpenAIEmbeddingOutcome => {
      calls += 1;
      return { ok: true, value: { vector: CONSTANT_VECTOR, modelId: DEFAULT_EMBEDDING.modelId } };
    },
  });
  return { adapter, calls: () => calls };
}

function pageItem(
  id: number,
  body: string,
  overrides: Partial<ConnectorSyncContentItem> = {},
): ConnectorSyncContentItem {
  const title = overrides.title ?? `Page ${String(id)}`;
  const html = `<!DOCTYPE html><html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
  return {
    itemKey: `confluence:${CONNECTOR_ID}:${String(id)}`,
    relativePath: `pages/${String(id)}.html`,
    title,
    bytes: new TextEncoder().encode(html),
    webuiPath: `/wiki/spaces/ENG/pages/${String(id)}`,
    ...overrides,
  };
}

function createShell(): void {
  createConnectorPodShell(
    { store, capsuleId: CAPSULE_ID, sourceId: SOURCE_ID },
    {
      definition: {
        provider: "confluence",
        connectorId: CONNECTOR_ID,
        baseUrl: BASE_URL,
        scopeKeys: ["ENG"],
        bounds: DEFAULT_ATLASSIAN_SYNC_BOUNDS,
      },
      displayName: "Engineering Wiki",
      embeddingModelIdentity: DEFAULT_EMBEDDING,
    },
  );
}

function indexingDeps(adapter: CountingAdapter): ConnectorPodIndexingDeps {
  return {
    store,
    capsuleId: CAPSULE_ID,
    sourceId: SOURCE_ID,
    parserRegistry: createDefaultParserRegistry(),
    embeddingAdapter: adapter.adapter,
  };
}

function keysOf(items: readonly ConnectorSyncContentItem[]): readonly string[] {
  return items.map((item) => item.itemKey);
}

describe("createConnectorPodShell", () => {
  it("creates a draft pod that already projects its approved connector scope", () => {
    createShell();
    const capsule = getCapsule(store, CAPSULE_ID);
    expect(capsule?.lifecycleState).toBe("draft");
    if (capsule === undefined) throw new Error("capsule missing");
    const summary = buildKnowledgePodSummary(store, capsule);
    expect(summary.readiness).toBe("draft");
    expect(summary.connectorSource).toEqual({
      provider: "confluence",
      connectorId: CONNECTOR_ID,
      scopeLabels: ["ENG"],
    });
  });
});

describe("applyConnectorSyncRun — first-sync-empty (KEIKO-0197)", () => {
  it("does not promote a bare pod to 'ready' when the very first sync fetches zero items", async () => {
    // KEIKO-0197: a first-ever applied run with zero items used to force lifecycleState to
    // 'ready' unconditionally even though ensureConnectorSourceAttached was skipped by
    // indexAppliedItems' items.length === 0 early return — leaving the capsule in the
    // self-contradictory state 'ready' with zero attached capsule_sources rows. The fix
    // scopes the itemCount === 0 → 'ready' branch to runs where the source was already
    // attached (a repeat/incremental sync reaffirming a prior ready state).
    createShell();
    const adapter = countingAdapter();
    const result = await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-first-empty",
      items: [],
      enumeratedItemKeys: [],
      deniedItemKeys: [],
      failedItemKeys: [],
    });
    expect(result.changeSummary.outcome).toBe("succeeded");
    const capsule = getCapsule(store, CAPSULE_ID);
    const attached = listCapsuleSources(store, CAPSULE_ID).some(
      (source) => source.id === SOURCE_ID,
    );
    // Acceptance from the finding: either the capsule is NOT 'ready', OR a source is attached.
    expect(capsule?.lifecycleState !== "ready" || attached).toBe(true);
  });
});

describe("applyConnectorSyncRun — two syncs at once", () => {
  function sync(runId: string, title?: string): ConnectorSyncRunInput {
    const items = title === undefined ? [] : [pageItem(1, "Article text", { title })];
    return {
      runId,
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
      providerWatermark: runId,
    };
  }

  it("reports a sync cancelled while it waited as cancelled and records it", async () => {
    createShell();
    const deps = indexingDeps(countingAdapter());
    await applyConnectorSyncRun(deps, sync("initial", "Original guide"));
    const controller = new AbortController();
    let waiting: ReturnType<typeof applyConnectorSyncRun> | undefined;

    await applyConnectorSyncRun(
      {
        ...deps,
        onIndexEvent: (event): void => {
          if (event.kind !== "job-completed") return;
          waiting ??= applyConnectorSyncRun(
            { ...deps, signal: controller.signal },
            sync("cancelled-while-waiting", "Updated guide"),
          );
          controller.abort();
        },
      },
      sync("earlier", "Original guide"),
    );

    expect((await waiting)?.changeSummary.outcome).toBe("cancelled");
    expect(readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.lastSyncRunId).toBe(
      "cancelled-while-waiting",
    );
  });

  it("removes nothing for a sync without items that was cancelled", async () => {
    createShell();
    const deps = indexingDeps(countingAdapter());
    await applyConnectorSyncRun(deps, sync("initial", "Original guide"));
    const controller = new AbortController();
    controller.abort();

    const result = await applyConnectorSyncRun(
      { ...deps, signal: controller.signal },
      sync("cancelled-removal"),
    );

    expect(result.changeSummary.outcome).toBe("cancelled");
    expect(readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID).size).toBe(1);
    expect(readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.providerWatermark).toBe(
      "initial",
    );
  });

  it("logs a sync's wait under the id of that sync", async () => {
    createShell();
    const deps = indexingDeps(countingAdapter());
    const ids: (string | undefined)[] = [];
    const first = applyConnectorSyncRun(deps, sync("initial", "Original guide"));
    const second = applyConnectorSyncRun(
      {
        ...deps,
        logSink: {
          write: (event): void => {
            if (event.op === "indexing.source.refresh-turn") ids.push(event.correlationId);
          },
        },
      },
      sync("waiting-sync", "Original guide"),
    );
    await Promise.all([first, second]);

    expect(ids).toStrictEqual(["waiting-sync", "waiting-sync"]);
  });

  it("publishes a later removal after the earlier sync, not under it", async () => {
    createShell();
    const deps = indexingDeps(countingAdapter());
    await applyConnectorSyncRun(deps, sync("initial", "Original guide"));
    let removal: ReturnType<typeof applyConnectorSyncRun> | undefined;

    await applyConnectorSyncRun(
      {
        ...deps,
        onIndexEvent: (event): void => {
          if (event.kind === "job-completed") {
            removal ??= applyConnectorSyncRun(deps, sync("removal"));
          }
        },
      },
      sync("earlier", "Updated guide"),
    );
    await removal;

    expect(readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)).toMatchObject({
      lastSyncRunId: "removal",
      providerWatermark: "removal",
    });
    expect(readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID).size).toBe(0);
    expect(buildConnectorSummaryDocumentCount()).toBe(0);
  });

  function buildConnectorSummaryDocumentCount(): number | undefined {
    const capsule = getCapsule(store, CAPSULE_ID);
    return capsule === undefined
      ? undefined
      : buildKnowledgePodSummary(store, capsule).counts.documentCount;
  }
});

describe("applyConnectorSyncRun — removals and the pod hold (FU-1223-04.9)", () => {
  const first = pageItem(1, "First text");
  const second = pageItem(2, "Second text");

  function storedPaths(): readonly unknown[] {
    return store._internal.db
      .prepare("SELECT document_path FROM documents WHERE capsule_id = :c ORDER BY document_path")
      .all({ c: CAPSULE_ID })
      .map((row) => row.document_path);
  }

  // A sync that keeps the second page and says that the first one is gone.
  function removingFirst(items: readonly ConnectorSyncContentItem[] = []): ConnectorSyncRunInput {
    return {
      runId: "removing-sync",
      items,
      carriedItemKeys: [second.itemKey],
      enumeratedItemKeys: [second.itemKey, ...keysOf(items)],
      deniedItemKeys: [],
      failedItemKeys: [],
    };
  }

  async function syncedPod(): Promise<ConnectorPodIndexingDeps> {
    createShell();
    const deps = indexingDeps(countingAdapter());
    await applyConnectorSyncRun(deps, {
      items: [first, second],
      enumeratedItemKeys: [first.itemKey, second.itemKey],
      deniedItemKeys: [],
      failedItemKeys: [],
    });
    return deps;
  }

  // Starts a removing sync while another run writes the pod; resolves once it waits or has ended.
  async function syncUnderAnotherRun(
    deps: ConnectorPodIndexingDeps,
    lines: KnowledgeLogEvent[],
  ): Promise<{ readonly sync: ReturnType<typeof applyConnectorSyncRun> }> {
    let report = (): void => undefined;
    const waiting = new Promise<void>((resolve) => {
      report = resolve;
    });
    const logSink = {
      write: (event: KnowledgeLogEvent): void => {
        if (event.op !== "indexing.source.refresh-turn") return;
        lines.push(event);
        report();
      },
    };
    const sync = applyConnectorSyncRun({ ...deps, logSink }, removingFirst());
    await Promise.race([sync, waiting]);
    return { sync };
  }

  it("removes no document while another run writes the pod, and does so once that run ended", async () => {
    const deps = await syncedPod();
    const lines: KnowledgeLogEvent[] = [];
    const release = holdPodForIndexing(CAPSULE_ID);
    try {
      const { sync } = await syncUnderAnotherRun(deps, lines);
      expect(storedPaths()).toStrictEqual(["pages/1.html", "pages/2.html"]);
      release();
      expect((await sync).changeSummary).toMatchObject({
        outcome: "succeeded",
        counts: { removedItems: 1 },
      });
    } finally {
      release();
    }

    expect(storedPaths()).toStrictEqual(["pages/2.html"]);
    expect(lines.map((line) => [line.correlationId, line.extra?.phase])).toStrictEqual([
      ["removing-sync", "queued"],
      ["removing-sync", "started"],
    ]);
  });

  it("removes nothing when it is cancelled while another run writes the pod", async () => {
    const deps = await syncedPod();
    const controller = new AbortController();
    const release = holdPodForIndexing(CAPSULE_ID);
    try {
      const { sync } = await syncUnderAnotherRun({ ...deps, signal: controller.signal }, []);
      controller.abort();
      expect((await sync).changeSummary.outcome).toBe("cancelled");
    } finally {
      release();
    }

    expect(storedPaths()).toStrictEqual(["pages/1.html", "pages/2.html"]);
  });

  it("does not log that its wait ended when it is cancelled under the other run", async () => {
    const deps = await syncedPod();
    const lines: KnowledgeLogEvent[] = [];
    const controller = new AbortController();
    const release = holdPodForIndexing(CAPSULE_ID);
    try {
      const { sync } = await syncUnderAnotherRun({ ...deps, signal: controller.signal }, lines);
      controller.abort();
      await sync;
    } finally {
      release();
    }

    expect(lines.map((line) => line.extra?.phase)).toStrictEqual(["queued"]);
  });

  it("logs the end of its wait for an earlier refresh also when it was cancelled meanwhile", async () => {
    const deps = await syncedPod();
    const lines: KnowledgeLogEvent[] = [];
    const controller = new AbortController();
    let end = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      end = resolve;
    });
    const earlier = inPodRefreshTurn({ capsuleId: CAPSULE_ID }, () => held);
    const { sync } = await syncUnderAnotherRun({ ...deps, signal: controller.signal }, lines);
    controller.abort();
    expect(lines.map((line) => line.extra?.phase)).toStrictEqual(["queued"]);
    end();
    await earlier;

    expect((await sync).changeSummary.outcome).toBe("cancelled");
    expect(lines.map((line) => line.extra?.phase)).toStrictEqual(["queued", "started"]);
  });

  it("leaves a pod in draft whose source was disconnected while the sync waited", async () => {
    const deps = await syncedPod();
    const release = holdPodForIndexing(CAPSULE_ID);
    try {
      const { sync } = await syncUnderAnotherRun(deps, []);
      removeSourceFromCapsule(store, CAPSULE_ID, SOURCE_ID);
      release();
      await expect(sync).rejects.toThrow("no approved connector source to sync");
    } finally {
      release();
    }

    expect(getCapsule(store, CAPSULE_ID)?.lifecycleState).toBe("draft");
    expect(readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID).size).toBe(0);
  });

  it("has removed the documents of its own indexing run before the next writer gets the pod", async () => {
    const deps = await syncedPod();
    let seen: Promise<readonly unknown[]> | undefined;

    await applyConnectorSyncRun(
      {
        ...deps,
        onIndexEvent: (event): void => {
          if (event.kind !== "job-started") return;
          seen ??= waitUntilPodIsIdle(CAPSULE_ID, undefined).then(storedPaths);
        },
      },
      removingFirst([pageItem(3, "Third text")]),
    );

    expect(await seen).toStrictEqual(["pages/2.html", "pages/3.html"]);
  });
});

describe("applyConnectorSyncRun — citation titles of an update that was not kept", () => {
  const titles = (): readonly unknown[] =>
    store._internal.db
      .prepare(
        "SELECT safe_display_name FROM documents WHERE capsule_id = :c ORDER BY document_path",
      )
      .all({ c: CAPSULE_ID })
      .map((row) => row.safe_display_name);

  function run(items: readonly ConnectorSyncContentItem[]): ConnectorSyncRunInput {
    return {
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
    };
  }

  it.each(["failed", "cancelled"] as const)(
    "keeps the title of the stored text when the update is %s",
    async (result) => {
      createShell();
      const deps = indexingDeps(countingAdapter());
      await applyConnectorSyncRun(deps, run([pageItem(1, "First text", { title: "Original" })]));
      const controller = new AbortController();

      const attempt = await applyConnectorSyncRun(
        {
          ...deps,
          signal: controller.signal,
          onIndexEvent: (event): void => {
            if (result === "cancelled" && event.kind === "document-chunked") controller.abort();
          },
          embeddingAdapter: {
            ...deps.embeddingAdapter,
            request: async (request): Promise<OpenAIEmbeddingOutcome> =>
              result === "failed" && request.input.includes("Second text")
                ? { ok: false, kind: "invalid-response" }
                : deps.embeddingAdapter.request(request),
          },
        },
        run([pageItem(1, "Second text", { title: "Replacement" })]),
      );

      expect(attempt.changeSummary.outcome).toBe(result);
      expect(titles()).toStrictEqual(["Original"]);
    },
  );

  it("retitles only the pages whose new text was stored", async () => {
    createShell();
    const deps = indexingDeps(countingAdapter());
    await applyConnectorSyncRun(deps, run([pageItem(1, "First text", { title: "Original" })]));
    const items = [
      pageItem(1, "Unavailable text", { title: "Discarded" }),
      pageItem(2, "Available text", { title: "Published" }),
    ];

    const result = await applyConnectorSyncRun(
      {
        ...deps,
        embeddingAdapter: {
          ...deps.embeddingAdapter,
          request: async (request): Promise<OpenAIEmbeddingOutcome> =>
            request.input.includes("Unavailable text")
              ? { ok: false, kind: "invalid-response" }
              : deps.embeddingAdapter.request(request),
        },
      },
      run(items),
    );

    expect(result.changeSummary.outcome).toBe("partial");
    expect(titles()).toStrictEqual(["Original", "Published"]);
  });
});

describe("applyConnectorSyncRun — initial sync", () => {
  it("indexes items through the shared pipeline, retitles documents, persists fingerprints, and reports added counts", async () => {
    createShell();
    const adapter = countingAdapter();
    const items = [
      pageItem(1, "The deployment pipeline runs on merge.", { title: "Deployment Guide" }),
      pageItem(2, "Rotate credentials quarterly."),
      pageItem(3, "Escalation goes to the on-call channel."),
    ];
    const result = await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-1",
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
    });
    expect(result.changeSummary.outcome).toBe("succeeded");
    expect(result.changeSummary.counts).toEqual({
      addedItems: 3,
      changedItems: 0,
      removedItems: 0,
      unchangedItems: 0,
      failedItems: 0,
      deniedItems: 0,
    });
    expect(result.changeSummary.fingerprintSetDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(result.summary.readiness).toBe("ready");
    expect(result.summary.counts.documentCount).toBe(3);
    expect(result.summary.connectorSource?.lastChangeSummary?.outcome).toBe("succeeded");
    expect(adapter.calls()).toBeGreaterThan(0);
    const fingerprints = readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect(fingerprints.size).toBe(3);

    // Retrieval flows through the ONE shared path with page-title citations.
    const retrieval = await runLocalKnowledgeRetrieval(
      { store, embeddingAdapter: adapter.adapter },
      { text: "How does the deployment pipeline run?", capsuleId: CAPSULE_ID, topK: 3 },
    );
    expect(retrieval.noEvidence).toBe(false);
    const titles = retrieval.references.map((ref) => ref.citation.safeDisplayName);
    expect(titles).toContain("Deployment Guide");

    // Citation click-through resolves to the provider webui link on the approved base URL.
    const reference = retrieval.references.find(
      (ref) => ref.citation.safeDisplayName === "Deployment Guide",
    );
    expect(reference).toBeDefined();
    const target = resolveConnectorCitationTarget(store, {
      capsuleId: CAPSULE_ID,
      sourceId: SOURCE_ID,
      documentId: reference?.citation.documentId ?? ("" as DocumentId),
    });
    expect(target).toMatchObject({
      ok: true,
      target: "https://tenant.example/wiki/spaces/ENG/pages/1",
      pageTitle: "Deployment Guide",
      itemKey: `confluence:${CONNECTOR_ID}:1`,
    });
  });

  it("reports partial with exact denied/failed counts while still indexing the healthy items", async () => {
    createShell();
    const adapter = countingAdapter();
    const items = [pageItem(1, "alpha"), pageItem(2, "beta")];
    const deniedKey = `confluence:${CONNECTOR_ID}:3`;
    const failedKey = `confluence:${CONNECTOR_ID}:4`;
    const result = await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-1",
      items,
      enumeratedItemKeys: [...keysOf(items), deniedKey, failedKey],
      deniedItemKeys: [deniedKey],
      failedItemKeys: [failedKey],
    });
    expect(result.changeSummary.outcome).toBe("partial");
    expect(result.changeSummary.counts).toMatchObject({
      addedItems: 2,
      removedItems: 0,
      failedItems: 1,
      deniedItems: 1,
    });
    // Denied/failed items keep NO baseline entry, so the next run retries them.
    const fingerprints = readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect([...fingerprints.keys()].sort()).toEqual([...keysOf(items)].sort());
    // A partial sync degrades the pod without hiding the content that did index.
    expect(result.summary.readiness).toBe("degraded");
    expect(result.summary.counts.documentCount).toBe(2);
    const metadata = readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID);
    expect(metadata?.lastSyncStatus).toBe("partial");
  });
});

describe("applyConnectorSyncRun — explicit re-sync", () => {
  it.each([false, true])(
    "keeps a temporarily unavailable page searchable (carried sync: %s)",
    async (carried) => {
      createShell();
      const adapter = countingAdapter();
      const deps = indexingDeps(adapter);
      const items = await initialSync(adapter);
      const keys = keysOf(items);
      const [unavailable, ...otherKeys] = keys;
      if (unavailable === undefined) throw new Error("Missing previously indexed page");
      const prior = readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID).get(unavailable);
      expect(prior).toBeDefined();
      const result = await applyConnectorSyncRun(deps, {
        items: carried ? [] : items.slice(1),
        enumeratedItemKeys: keys,
        deniedItemKeys: [],
        failedItemKeys: [unavailable],
        providerWatermark: "2026-07-14T12:00:00.000Z",
        ...(carried ? { carriedItemKeys: otherKeys } : {}),
      });
      expect(result.changeSummary.outcome).toBe("partial");
      expect(result.changeSummary.counts).toMatchObject({ removedItems: 0, failedItems: 1 });
      expect(readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID).get(unavailable)).toEqual(
        prior,
      );
      expect(
        readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.providerWatermark,
      ).toBeUndefined();
      recordUnappliedConnectorSyncRun(deps, { outcome: "cancelled" });
      expect(
        readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.providerWatermark,
      ).toBeUndefined();
      const answer = await runLocalKnowledgeRetrieval(
        { store, embeddingAdapter: adapter.adapter },
        { text: "Original content one", capsuleId: CAPSULE_ID, topK: 4 },
      );
      expect(answer.references.map((ref) => ref.citation.safeDisplayName)).toContain("Page 1");

      const restored = await applyConnectorSyncRun(deps, {
        items: [pageItem(1, "Replacement content"), ...items.slice(1)],
        enumeratedItemKeys: keys,
        deniedItemKeys: [],
        failedItemKeys: [],
      });
      expect(restored.changeSummary.counts).toMatchObject({ addedItems: 0, changedItems: 1 });
      expect(readIndexedConnectorItemKeys(store, CAPSULE_ID, SOURCE_ID)).toContain(unavailable);
    },
  );

  async function initialSync(
    adapter: CountingAdapter,
  ): Promise<readonly ConnectorSyncContentItem[]> {
    const items = [
      pageItem(1, "Original content one."),
      pageItem(2, "Original content two."),
      pageItem(3, "Original content three."),
      pageItem(4, "Original content four."),
    ];
    await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-initial",
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
      providerWatermark: "2026-07-14T11:00:00.000Z",
    });
    return items;
  }

  it("re-syncing identical content re-indexes NOTHING (embedding calls stay at the per-job probe cost)", async () => {
    createShell();
    const adapter = countingAdapter();
    const items = await initialSync(adapter);
    const callsAfterInitial = adapter.calls();
    const runIdentical = async (
      runId: string,
    ): Promise<Awaited<ReturnType<typeof applyConnectorSyncRun>>> =>
      applyConnectorSyncRun(indexingDeps(adapter), {
        runId,
        items,
        enumeratedItemKeys: keysOf(items),
        deniedItemKeys: [],
        failedItemKeys: [],
      });
    const first = await runIdentical("run-identical-1");
    const probeCost = adapter.calls() - callsAfterInitial;
    const second = await runIdentical("run-identical-2");
    for (const result of [first, second]) {
      expect(result.changeSummary.counts).toMatchObject({
        addedItems: 0,
        changedItems: 0,
        removedItems: 0,
        unchangedItems: 4,
      });
      expect(result.indexing?.skippedDocuments).toBe(4);
      expect(result.indexing?.processedDocuments).toBe(0);
    }
    // No document embeds on an identical run: the call delta is exactly the constant per-job
    // capability-probe cost, run after run — zero chunk embeddings.
    expect(adapter.calls() - callsAfterInitial).toBe(probeCost * 2);
  });

  it("re-indexes ONLY changed pages (embedding call counts), detects removals from the enumerated set, and reports exact counts", async () => {
    createShell();
    const adapter = countingAdapter();
    await initialSync(adapter);
    const callsAfterInitial = adapter.calls();
    expect(callsAfterInitial).toBeGreaterThan(0);

    // Mutations upstream: page 1 changed, page 5 added, page 4 removed, pages 2+3 unchanged.
    const resync = [
      pageItem(1, "Edited content one — new revision."),
      pageItem(2, "Original content two."),
      pageItem(3, "Original content three."),
      pageItem(5, "Brand new page five."),
    ];
    const result = await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-resync",
      items: resync,
      enumeratedItemKeys: keysOf(resync),
      deniedItemKeys: [],
      failedItemKeys: [],
    });
    expect(result.changeSummary.outcome).toBe("succeeded");
    expect(result.changeSummary.counts).toEqual({
      addedItems: 1,
      changedItems: 1,
      removedItems: 1,
      unchangedItems: 2,
      failedItems: 0,
      deniedItems: 0,
    });

    // Unchanged pages skip re-embedding: exactly the changed page and the added page process.
    expect(adapter.calls()).toBeGreaterThan(callsAfterInitial);
    expect(result.indexing?.skippedDocuments).toBe(2);
    expect(result.indexing?.processedDocuments).toBe(2);

    // The removed page left the index and the fingerprint baseline.
    expect(result.summary.counts.documentCount).toBe(4);
    const fingerprints = readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect(fingerprints.has(`confluence:${CONNECTOR_ID}:4`)).toBe(false);
    const retrieval = await runLocalKnowledgeRetrieval(
      { store, embeddingAdapter: adapter.adapter },
      { text: "Original content four", capsuleId: CAPSULE_ID, topK: 10 },
    );
    const titles = retrieval.references.map((ref) => ref.citation.safeDisplayName);
    expect(titles).not.toContain("Page 4");
  });

  it("asks which model questions are asked with while it re-indexes", async () => {
    createShell();
    const adapter = countingAdapter();
    const items = await initialSync(adapter);
    const searchModel = vi.fn(() => ({ modelId: "another", provider: "p" }));
    await applyConnectorSyncRun(
      {
        ...indexingDeps(adapter),
        searchModel,
        onIndexEvent: () => {
          const pod = getCapsule(store, CAPSULE_ID);
          if (pod?.lifecycleState === "indexing") expect(capsuleCanAnswer(store, pod)).toBe(false);
        },
      },
      {
        runId: "run-search-model",
        items,
        enumeratedItemKeys: keysOf(items),
        deniedItemKeys: [],
        failedItemKeys: [],
      },
    );
    expect(searchModel).toHaveBeenCalled();
  });

  it("never counts a denied/failed item as removed (enumeration keeps it within scope)", async () => {
    createShell();
    const adapter = countingAdapter();
    await initialSync(adapter);
    const deniedKey = `confluence:${CONNECTOR_ID}:4`;
    const resync = [
      pageItem(1, "Original content one."),
      pageItem(2, "Original content two."),
      pageItem(3, "Original content three."),
    ];
    const result = await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-resync",
      items: resync,
      enumeratedItemKeys: [...keysOf(resync), deniedKey],
      deniedItemKeys: [deniedKey],
      failedItemKeys: [],
    });
    expect(result.changeSummary.counts.removedItems).toBe(0);
    expect(result.changeSummary.counts.deniedItems).toBe(1);
    expect(result.changeSummary.outcome).toBe("partial");
  });

  it("removes a denied page although another page fails to index in the same run", async () => {
    createShell();
    const items = await initialSync(countingAdapter());
    const adapter = scriptedAdapter({
      identity: DEFAULT_EMBEDDING,
      responder: (request): OpenAIEmbeddingOutcome =>
        request.input.includes("REFUSED")
          ? { ok: false, kind: "unsupported-model" }
          : { ok: true, value: { vector: CONSTANT_VECTOR, modelId: DEFAULT_EMBEDDING.modelId } },
    });

    await applyConnectorSyncRun(indexingDeps({ adapter, calls: () => 0 }), {
      runId: "run-mixed-failure",
      items: [pageItem(1, "REFUSED content."), ...items.slice(1, 3)],
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [`confluence:${CONNECTOR_ID}:4`],
      failedItemKeys: [],
    });

    const paths = store._internal.db
      .prepare("SELECT document_path AS path FROM documents ORDER BY document_path")
      .all()
      .map((row) => (row as { readonly path: string }).path);
    expect(paths).toEqual(["pages/1.html", "pages/2.html", "pages/3.html"]);
  });

  it.each(["denied", "omitted", "omitted without a fingerprint"] as const)(
    "withdraws a page that is %s when a temporary fetch failure and a failed replacement coexist",
    async (withdrawal) => {
      createShell();
      const items = await initialSync(countingAdapter());
      const [withdrawn, changing, unavailable] = items;
      if (withdrawn === undefined || changing === undefined || unavailable === undefined)
        throw new Error("Missing indexed page fixtures");
      // Earlier runs can retain a readable document after giving up its outdated fingerprint.
      if (withdrawal !== "omitted") {
        store._internal.db
          .prepare("DELETE FROM connector_item_fingerprints WHERE capsule_id = ? AND item_key = ?")
          .run(CAPSULE_ID, withdrawn.itemKey);
      }
      const adapter = scriptedAdapter({
        identity: DEFAULT_EMBEDDING,
        responder: (request): OpenAIEmbeddingOutcome =>
          request.input.includes("REFUSED")
            ? { ok: false, kind: "unsupported-model" }
            : { ok: true, value: { vector: CONSTANT_VECTOR, modelId: DEFAULT_EMBEDDING.modelId } },
      });
      const result = await applyConnectorSyncRun(indexingDeps({ adapter, calls: () => 0 }), {
        items: [pageItem(2, "REFUSED replacement")],
        enumeratedItemKeys: keysOf(withdrawal === "denied" ? items : items.slice(1)),
        deniedItemKeys: withdrawal === "denied" ? [withdrawn.itemKey] : [],
        failedItemKeys: [unavailable.itemKey],
      });
      expect(result.changeSummary.outcome).toBe("failed");
      const paths = store._internal.db
        .prepare("SELECT document_path FROM documents WHERE capsule_id = ? ORDER BY document_path")
        .all(CAPSULE_ID)
        .map((row) => row.document_path);
      expect(paths).toEqual(["pages/2.html", "pages/3.html", "pages/4.html"]);
      const fingerprints = readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID);
      expect(fingerprints.has(withdrawn.itemKey)).toBe(false);
      expect(fingerprints.has(unavailable.itemKey)).toBe(true);
    },
  );

  it("keeps indexing as the reason when one page of a run cannot be indexed", async () => {
    createShell();
    const items = await initialSync(countingAdapter());
    const adapter = scriptedAdapter({
      identity: DEFAULT_EMBEDDING,
      responder: (request): OpenAIEmbeddingOutcome =>
        request.input.includes("REFUSED")
          ? { ok: false, kind: "unsupported-model" }
          : { ok: true, value: { vector: CONSTANT_VECTOR, modelId: DEFAULT_EMBEDDING.modelId } },
    });

    const result = await applyConnectorSyncRun(indexingDeps({ adapter, calls: () => 0 }), {
      runId: "run-one-refused",
      items: [pageItem(1, "REFUSED content."), ...items.slice(1)],
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
    });

    expect(result.changeSummary.outcome).toBe("partial");
    expect(readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.lastFailureReason).toBe(
      "indexing-failed",
    );
  });

  it("applies an empty enumerated scope as full removal without touching the indexing pipeline", async () => {
    createShell();
    const adapter = countingAdapter();
    await initialSync(adapter);
    const callsAfterInitial = adapter.calls();
    const result = await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-empty",
      items: [],
      enumeratedItemKeys: [],
      deniedItemKeys: [],
      failedItemKeys: [],
    });
    expect(result.changeSummary.counts.removedItems).toBe(4);
    expect(result.changeSummary.outcome).toBe("succeeded");
    expect(adapter.calls()).toBe(callsAfterInitial);
    expect(result.summary.counts.documentCount).toBe(0);
    expect(readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID).size).toBe(0);
  });

  it("keeps the prior baseline when the indexing run itself fails (retry re-diffs the last good state)", async () => {
    createShell();
    const adapter = countingAdapter();
    const initial = await initialSync(adapter);
    const failingAdapter = scriptedAdapter({
      identity: DEFAULT_EMBEDDING,
      responder: (): OpenAIEmbeddingOutcome => ({ ok: false, kind: "timeout" }),
    });
    const resync = [pageItem(1, "Edited content one — new revision.")];
    const result = await applyConnectorSyncRun(
      { ...indexingDeps(adapter), embeddingAdapter: failingAdapter },
      {
        runId: "run-broken",
        items: resync,
        enumeratedItemKeys: keysOf(initial),
        deniedItemKeys: [],
        failedItemKeys: [],
      },
    );
    expect(result.changeSummary.outcome).toBe("failed");
    // Not applied: zero added/changed/removed, and the prior 4-item baseline is untouched so the
    // next attempt re-diffs against the last good state.
    expect(result.changeSummary.counts.addedItems).toBe(0);
    expect(result.changeSummary.counts.changedItems).toBe(0);
    expect(result.changeSummary.counts.removedItems).toBe(0);
    expect(readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID).size).toBe(4);
  });
});

describe("recordUnappliedConnectorSyncRun — degradation mapping", () => {
  it.each(["rate-limited", "timeout"] as const)(
    "keeps answering after an unapplied %s sync and reports the failed attempt",
    async (failureReason) => {
      createShell();
      const deps = indexingDeps(countingAdapter());
      const items = [pageItem(1, "The release pipeline uses a signing step.")];
      await applyConnectorSyncRun(deps, {
        items,
        enumeratedItemKeys: keysOf(items),
        deniedItemKeys: [],
        failedItemKeys: [],
      });

      const result = recordUnappliedConnectorSyncRun(deps, { outcome: "failed", failureReason });

      expect(result.changeSummary.outcome).toBe("failed");
      const capsule = getCapsule(store, CAPSULE_ID);
      expect(capsule?.lifecycleState).toBe("ready");
      expect(capsule !== undefined && capsuleCanAnswer(store, capsule)).toBe(true);
      expect(readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID).size).toBe(1);
    },
  );

  it("needs sync after a complete enumeration removes the last searchable item", async () => {
    createShell();
    const deps = indexingDeps(countingAdapter());
    const items = [pageItem(1, "The release pipeline uses a signing step.")];
    await applyConnectorSyncRun(deps, {
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
    });

    await applyConnectorSyncRun(deps, {
      items: [],
      enumeratedItemKeys: [],
      deniedItemKeys: [],
      failedItemKeys: [],
    });

    expect(getCapsule(store, CAPSULE_ID)?.lifecycleState).toBe("stale");
    expect(readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID).size).toBe(0);
  });
  it("maps auth-failed to an unavailable pod with credential remediation guidance", async () => {
    createShell();
    const adapter = countingAdapter();
    const items = [pageItem(1, "content")];
    await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-1",
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
    });
    const result = recordUnappliedConnectorSyncRun(
      { store, capsuleId: CAPSULE_ID, sourceId: SOURCE_ID },
      { runId: "run-2", outcome: "failed", failureReason: "auth-failed" },
    );
    expect(result.changeSummary.outcome).toBe("failed");
    expect(result.changeSummary.counts.addedItems).toBe(0);
    expect(result.summary.readiness).toBe("unavailable");
    expect(
      result.summary.degradationReasons.some((reason) =>
        reason.includes("verify or rotate the Atlassian credential"),
      ),
    ).toBe(true);
    // The prior fingerprint baseline stays intact for the next attempt.
    expect(readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID).size).toBe(1);
  });

  it("keeps the pod state unchanged on a cancelled run and reports zero change counts", async () => {
    createShell();
    const adapter = countingAdapter();
    const items = [pageItem(1, "content")];
    await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-1",
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
    });
    const result = recordUnappliedConnectorSyncRun(
      { store, capsuleId: CAPSULE_ID, sourceId: SOURCE_ID },
      { runId: "run-2", outcome: "cancelled" },
    );
    expect(result.changeSummary.outcome).toBe("cancelled");
    expect(getCapsule(store, CAPSULE_ID)?.lifecycleState).toBe("ready");
    expect(result.summary.counts.documentCount).toBe(1);
  });

  it("degrades a bounds-truncated run to partial guidance without committing anything", () => {
    createShell();
    const result = recordUnappliedConnectorSyncRun(
      { store, capsuleId: CAPSULE_ID, sourceId: SOURCE_ID },
      { runId: "run-1", outcome: "partial", failureReason: "bounds-exceeded" },
    );
    expect(result.changeSummary.outcome).toBe("partial");
    expect(result.changeSummary.counts.removedItems).toBe(0);
    expect(result.summary.degradationReasons.some((reason) => reason.includes("run bounds"))).toBe(
      true,
    );
  });

  it("fails closed when no approved connector scope exists", () => {
    expect(() =>
      recordUnappliedConnectorSyncRun(
        { store, capsuleId: CAPSULE_ID, sourceId: SOURCE_ID },
        { runId: "run-1", outcome: "failed", failureReason: "unavailable" },
      ),
    ).toThrow(/no approved connector source/u);
  });
});

describe("redaction (ADR-0128 D6)", () => {
  it("keeps page bodies and content out of every summary, change-summary, and metadata payload", async () => {
    createShell();
    const adapter = countingAdapter();
    const secretBody = "SECRET-BODY-MARKER-do-not-leak";
    const items = [pageItem(1, secretBody)];
    const result = await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-1",
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
    });
    const metadata = readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID);
    const scanned = JSON.stringify({
      summary: result.summary,
      changeSummary: result.changeSummary,
      metadata,
    });
    expect(scanned).not.toContain(secretBody);
  });
});

// ─── Jira incremental carry-forward (#2243) ─────────────────────────────────────
function jiraItem(
  id: number,
  body: string,
  overrides: Partial<ConnectorSyncContentItem> = {},
): ConnectorSyncContentItem {
  const title = overrides.title ?? `PLAT-${String(id)}: Issue ${String(id)}`;
  const html = `<!DOCTYPE html><html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`;
  return {
    itemKey: `jira:${CONNECTOR_ID}:${String(10_000 + id)}`,
    relativePath: `issues/${String(10_000 + id)}.html`,
    title,
    bytes: new TextEncoder().encode(html),
    webuiPath: `/browse/PLAT-${String(id)}`,
    citationMetadataJson: JSON.stringify({
      issueKey: `PLAT-${String(id)}`,
      status: "In Progress",
      issueType: "Bug",
      labels: ["auth"],
    }),
    ...overrides,
  };
}

function createJiraShell(): void {
  createConnectorPodShell(
    { store, capsuleId: CAPSULE_ID, sourceId: SOURCE_ID },
    {
      definition: {
        provider: "jira",
        connectorId: CONNECTOR_ID,
        baseUrl: BASE_URL,
        scopeKeys: ["PLAT"],
        jql: "labels = auth",
        bounds: DEFAULT_ATLASSIAN_SYNC_BOUNDS,
      },
      displayName: "Platform Issues",
      embeddingModelIdentity: DEFAULT_EMBEDDING,
    },
  );
}

describe("applyConnectorSyncRun — Jira incremental carry-forward (#2243)", () => {
  const WATERMARK_1 = "2026-05-01T10:00:00.000+0000";
  const WATERMARK_2 = "2026-05-02T09:30:00.000+0000";

  async function initialJiraSync(
    adapter: CountingAdapter,
  ): Promise<readonly ConnectorSyncContentItem[]> {
    const items = [
      jiraItem(1, "Login fails on refresh."),
      jiraItem(2, "Token rotation is flaky."),
      jiraItem(3, "Session cache never expires."),
      jiraItem(4, "Password reset email delayed."),
    ];
    await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-initial",
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
      providerWatermark: WATERMARK_1,
    });
    return items;
  }

  it("moves the pod's pin when a sync removes the last vector of the earlier space", async () => {
    createJiraShell();
    const adapter = countingAdapter();
    const items = await initialJiraSync(adapter);
    const identity = getCapsule(store, CAPSULE_ID)?.embeddingModelIdentity;
    if (identity === undefined) throw new Error("capsule missing");
    // Recreate a pre-v38 mixed index by moving the pin before each write.
    updateCapsuleEmbeddingModelIdentity(store, CAPSULE_ID, {
      ...identity,
      embeddingSpaceFingerprint: "space-later",
    });
    store._internal.db.exec(
      "UPDATE vectors SET embedding_space_fingerprint = 'space-later', created_at = 2",
    );
    updateCapsuleEmbeddingModelIdentity(store, CAPSULE_ID, {
      ...identity,
      embeddingSpaceFingerprint: "space-earlier",
    });
    store._internal.db.exec(
      `UPDATE vectors SET embedding_space_fingerprint = 'space-earlier', created_at = 1
       WHERE rowid = (SELECT v.rowid FROM vectors v JOIN documents d ON d.id = v.document_id
         WHERE d.document_path LIKE '%10001.html')`,
    );
    const kept = items.slice(1);
    const lines: { readonly op: string; readonly correlationId?: string | undefined }[] = [];
    const logSink = { write: (event: KnowledgeLogEvent): void => void lines.push(event) };
    await applyConnectorSyncRun(
      { ...indexingDeps(adapter), logSink },
      {
        runId: "run-removal",
        // An incremental sync fetches nothing that did not change; the removal is the sink's own.
        items: [],
        carriedItemKeys: keysOf(kept),
        enumeratedItemKeys: keysOf(kept),
        deniedItemKeys: [],
        failedItemKeys: [],
      },
    );
    expect(getCapsule(store, CAPSULE_ID)?.embeddingModelIdentity.embeddingSpaceFingerprint).toBe(
      "space-later",
    );
    expect(
      lines.filter((line) => line.op === "embedding.preflight.identity-settled"),
    ).toMatchObject([{ correlationId: "run-removal" }]);
  });

  it("persists the approved JQL and advances the provider watermark only on applied runs", async () => {
    createJiraShell();
    const adapter = countingAdapter();
    await initialJiraSync(adapter);
    const metadata = readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID);
    expect(metadata?.jql).toBe("labels = auth");
    expect(metadata?.providerWatermark).toBe(WATERMARK_1);

    recordUnappliedConnectorSyncRun(
      { store, capsuleId: CAPSULE_ID, sourceId: SOURCE_ID },
      { runId: "run-cancelled", outcome: "cancelled" },
    );
    expect(readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.providerWatermark).toBe(
      WATERMARK_1,
    );
  });

  it("carries unchanged issues without re-indexing them: exact counts, retained documents, retained baseline metadata", async () => {
    createJiraShell();
    const adapter = countingAdapter();
    const initial = await initialJiraSync(adapter);
    const callsAfterInitial = adapter.calls();

    // Incremental run: only issue 1 changed and was re-fetched; issues 2-4 carry forward.
    const changed = jiraItem(1, "Login fails on refresh — new root cause identified.");
    const carriedKeys = keysOf(initial.slice(1));
    const result = await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-incremental",
      items: [changed],
      enumeratedItemKeys: [changed.itemKey],
      deniedItemKeys: [],
      failedItemKeys: [],
      carriedItemKeys: carriedKeys,
      providerWatermark: WATERMARK_2,
    });
    expect(result.changeSummary.outcome).toBe("succeeded");
    expect(result.changeSummary.counts).toEqual({
      addedItems: 0,
      changedItems: 1,
      removedItems: 0,
      unchangedItems: 3,
      failedItems: 0,
      deniedItems: 0,
    });
    // Only the changed issue re-indexed (call-count evidence); carried documents stayed indexed.
    expect(result.indexing?.processedDocuments).toBe(1);
    expect(adapter.calls()).toBeGreaterThan(callsAfterInitial);
    expect(result.summary.counts.documentCount).toBe(4);
    const retrieval = await runLocalKnowledgeRetrieval(
      { store, embeddingAdapter: adapter.adapter },
      { text: "Session cache never expires", capsuleId: CAPSULE_ID, topK: 4 },
    );
    const titles = retrieval.references.map((ref) => ref.citation.safeDisplayName);
    expect(titles).toContain("PLAT-3: Issue 3");
    // Carried baseline entries survive verbatim, citation metadata included.
    const fingerprints = readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect(fingerprints.size).toBe(4);
    expect(fingerprints.get(`jira:${CONNECTOR_ID}:10003`)?.citationMetadataJson).toContain(
      '"issueKey":"PLAT-3"',
    );
    expect(readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.providerWatermark).toBe(
      WATERMARK_2,
    );
  });

  it("removes issues that left the enumerated set (deleted or moved out of JQL) on a carried run", async () => {
    createJiraShell();
    const adapter = countingAdapter();
    const initial = await initialJiraSync(adapter);
    // Issue 4 no longer matches the approved JQL upstream: not fetched, not carried.
    const carriedKeys = keysOf(initial.slice(1, 3));
    const changed = jiraItem(1, "Edited body.");
    const result = await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-incremental",
      items: [changed],
      enumeratedItemKeys: [changed.itemKey],
      deniedItemKeys: [],
      failedItemKeys: [],
      carriedItemKeys: carriedKeys,
      providerWatermark: WATERMARK_2,
    });
    expect(result.changeSummary.counts).toMatchObject({
      changedItems: 1,
      removedItems: 1,
      unchangedItems: 2,
    });
    expect(result.summary.counts.documentCount).toBe(3);
    const fingerprints = readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect(fingerprints.has(`jira:${CONNECTOR_ID}:10004`)).toBe(false);
  });

  it("prunes the stale document of an issue that failed or was denied during a carried run", async () => {
    createJiraShell();
    const adapter = countingAdapter();
    const initial = await initialJiraSync(adapter);
    // Issue 1 updated upstream but its re-fetch was denied (403): enumerated, not fetched, not
    // carried. Its stale local copy must not linger as if current.
    const deniedKey = keysOf(initial)[0] ?? "";
    const carriedKeys = keysOf(initial.slice(1));
    const result = await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-incremental",
      items: [],
      enumeratedItemKeys: [deniedKey],
      deniedItemKeys: [deniedKey],
      failedItemKeys: [],
      carriedItemKeys: carriedKeys,
      providerWatermark: WATERMARK_2,
    });
    expect(result.changeSummary.outcome).toBe("partial");
    expect(result.changeSummary.counts).toMatchObject({
      removedItems: 0,
      deniedItems: 1,
      unchangedItems: 3,
    });
    expect(result.summary.counts.documentCount).toBe(3);
    const fingerprints = readConnectorItemFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect(fingerprints.has(deniedKey)).toBe(false);
  });

  it("resolves Jira citations to the browse URL with validated structured metadata", async () => {
    createJiraShell();
    const adapter = countingAdapter();
    const items = [
      jiraItem(1, "Login fails on refresh."),
      jiraItem(2, "Corrupt metadata row.", { citationMetadataJson: "{not json" }),
    ];
    await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-1",
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
      providerWatermark: WATERMARK_1,
    });
    const retrieval = await runLocalKnowledgeRetrieval(
      { store, embeddingAdapter: adapter.adapter },
      { text: "Login fails on refresh", capsuleId: CAPSULE_ID, topK: 2 },
    );
    const byTitle = new Map(
      retrieval.references.map((ref) => [ref.citation.safeDisplayName, ref.citation.documentId]),
    );
    const resolved = resolveConnectorCitationTarget(store, {
      capsuleId: CAPSULE_ID,
      sourceId: SOURCE_ID,
      documentId: byTitle.get("PLAT-1: Issue 1") ?? ("" as DocumentId),
    });
    expect(resolved).toMatchObject({
      ok: true,
      target: "https://tenant.example/browse/PLAT-1",
      pageTitle: "PLAT-1: Issue 1",
      itemKey: `jira:${CONNECTOR_ID}:10001`,
      citationMetadata: {
        issueKey: "PLAT-1",
        status: "In Progress",
        issueType: "Bug",
        labels: ["auth"],
      },
    });
    // An unvalidated persisted projection degrades to a link-only citation, never raw fields.
    const corrupt = resolveConnectorCitationTarget(store, {
      capsuleId: CAPSULE_ID,
      sourceId: SOURCE_ID,
      documentId: byTitle.get("PLAT-2: Issue 2") ?? ("" as DocumentId),
    });
    expect(corrupt.ok).toBe(true);
    if (corrupt.ok) expect(corrupt.citationMetadata).toBeUndefined();
  });

  describe("applyConnectorSyncRun — a sync that only moves the search model (#4821)", () => {
    const NEXT = { ...DEFAULT_EMBEDDING, modelId: "next-embedding-model" };

    function movingDeps(outcome: () => OpenAIEmbeddingOutcome): ConnectorPodIndexingDeps {
      return {
        ...indexingDeps(countingAdapter()),
        embeddingAdapter: scriptedAdapter({ identity: NEXT, responder: outcome }),
        replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      };
    }

    const answered = (): OpenAIEmbeddingOutcome => ({
      ok: true,
      value: { vector: CONSTANT_VECTOR, modelId: NEXT.modelId },
    });

    async function syncNothingNew(
      deps: ConnectorPodIndexingDeps,
      carried: readonly string[],
    ): Promise<Awaited<ReturnType<typeof applyConnectorSyncRun>>> {
      return applyConnectorSyncRun(deps, {
        runId: "run-model-only",
        items: [],
        enumeratedItemKeys: [],
        deniedItemKeys: [],
        failedItemKeys: [],
        carriedItemKeys: carried,
        providerWatermark: WATERMARK_2,
      });
    }

    it("reports a failed move as a failed run and keeps the pod on its earlier model", async () => {
      createJiraShell();
      const initial = await initialJiraSync(countingAdapter());

      const result = await syncNothingNew(
        movingDeps(() => ({ ok: false, kind: "wrong-header" })),
        keysOf(initial),
      );

      expect(result.changeSummary.outcome).toBe("failed");
      expect(readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.lastFailureReason).toBe(
        "indexing-failed",
      );
      expect(getCapsule(store, CAPSULE_ID)?.embeddingModelIdentity.modelId).toBe(
        DEFAULT_EMBEDDING.modelId,
      );
      expect(readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.providerWatermark).toBe(
        WATERMARK_1,
      );
    });

    // Without the stored text only a new extraction can build the index, and a carried item is not
    // fetched: it must leave the baseline, or no later sync would read it again.
    it("forgets the items whose stored text is gone, so the next sync fetches them", async () => {
      createJiraShell();
      const initial = await initialJiraSync(countingAdapter());
      store._internal.db.exec(
        "DELETE FROM document_texts; UPDATE chunks SET augmented_text = NULL",
      );

      const result = await syncNothingNew(movingDeps(answered), keysOf(initial));

      expect(getCapsule(store, CAPSULE_ID)?.embeddingModelIdentity.modelId).toBe(NEXT.modelId);
      expect(readIndexedConnectorItemKeys(store, CAPSULE_ID, SOURCE_ID)).toEqual([]);
      // The pod answers nothing now, so the run does not report success.
      expect(result.changeSummary.outcome).toBe("partial");
      expect(result.changeSummary.counts).toMatchObject({
        failedItems: keysOf(initial).length,
        unchangedItems: 0,
      });
      expect(readConnectorSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.lastFailureReason).toBe(
        "indexing-failed",
      );
    });

    it("counts an unavailable item only once if its stored text was also lost", async () => {
      createJiraShell();
      const initial = await initialJiraSync(countingAdapter());
      const [unavailable, ...carried] = keysOf(initial);
      if (unavailable === undefined) throw new Error("Missing indexed issue fixtures");
      store._internal.db.exec(
        "DELETE FROM document_texts; UPDATE chunks SET augmented_text = NULL",
      );
      const result = await applyConnectorSyncRun(movingDeps(answered), {
        items: [],
        enumeratedItemKeys: keysOf(initial),
        deniedItemKeys: [],
        failedItemKeys: [unavailable],
        carriedItemKeys: carried,
      });

      expect(result.changeSummary.outcome).toBe("partial");
      expect(result.changeSummary.counts).toMatchObject({
        failedItems: initial.length,
        unchangedItems: 0,
      });
    });

    // FU-1223-04.75: "ready" offered a pod for questions that had nothing left to answer from.
    describe("a pod whose documents all wait to be read is not ready", () => {
      function podState(): { readonly lifecycle: string | undefined; readonly answers: boolean } {
        const capsule = getCapsule(store, CAPSULE_ID);
        return {
          lifecycle: capsule?.lifecycleState,
          answers: capsule !== undefined && capsuleCanAnswer(store, capsule),
        };
      }

      function storedPodSummary(): ReturnType<typeof buildKnowledgePodSummary> {
        const capsule = getCapsule(store, CAPSULE_ID);
        if (capsule === undefined) throw new Error("the pod is gone");
        return buildKnowledgePodSummary(store, capsule);
      }

      function loseStoredText(): void {
        store._internal.db.exec(
          "DELETE FROM document_texts; UPDATE chunks SET augmented_text = NULL",
        );
      }

      // Every item is asked for again, and the provider delivers none of them.
      async function syncFetchingNothing(
        deps: ConnectorPodIndexingDeps,
        failed: readonly string[],
      ): Promise<Awaited<ReturnType<typeof applyConnectorSyncRun>>> {
        return applyConnectorSyncRun(deps, {
          runId: "run-fetching-nothing",
          items: [],
          enumeratedItemKeys: failed,
          deniedItemKeys: [],
          failedItemKeys: failed,
        });
      }

      function emptyItem(id: number): ConnectorSyncContentItem {
        return jiraItem(id, "", {
          bytes: new TextEncoder().encode("<!DOCTYPE html><html><body></body></html>"),
        });
      }

      // The model answers the check before the run and refuses the items that say so.
      function refusingDeps(): ConnectorPodIndexingDeps {
        return {
          ...indexingDeps(countingAdapter()),
          embeddingAdapter: scriptedAdapter({
            identity: DEFAULT_EMBEDDING,
            responder: (request): OpenAIEmbeddingOutcome =>
              request.input.includes("Never indexed")
                ? { ok: false, kind: "wrong-header" }
                : {
                    ok: true,
                    value: { vector: CONSTANT_VECTOR, modelId: DEFAULT_EMBEDDING.modelId },
                  },
          }),
        };
      }

      async function syncRefusingOne(
        items: readonly ConnectorSyncContentItem[],
      ): Promise<Awaited<ReturnType<typeof applyConnectorSyncRun>>> {
        return applyConnectorSyncRun(refusingDeps(), {
          runId: "run-first",
          items,
          enumeratedItemKeys: keysOf(items),
          deniedItemKeys: [],
          failedItemKeys: [],
        });
      }

      function documentStatuses(): readonly unknown[] {
        return store._internal.db
          .prepare("SELECT status FROM documents WHERE capsule_id = :c ORDER BY document_path")
          .all({ c: String(CAPSULE_ID) })
          .map((row) => row.status);
      }

      it("needs processing after the move, until a sync has read the items again", async () => {
        createJiraShell();
        const initial = await initialJiraSync(countingAdapter());
        loseStoredText();
        const log: KnowledgeLogEvent[] = [];
        const logSink = { write: (event: KnowledgeLogEvent): void => void log.push(event) };
        const deps = movingDeps(answered);

        const moved = await syncNothingNew({ ...deps, logSink }, keysOf(initial));

        expect(moved.summary.counts).toMatchObject({
          documentCount: initial.length,
          vectorCount: 0,
        });
        expect(podState()).toEqual({ lifecycle: "stale", answers: false });
        expect(moved.summary.readiness).toBe("stale");
        // The run itself succeeded, so its closing line has to say what became of the pod.
        const finished = log.find((event) => event.op === "indexing.job.finished");
        expect(finished?.correlationId).toBe(
          log.find((event) => event.op === "indexing.pod.model-replaced")?.correlationId,
        );
        expect(finished?.extra).toMatchObject({ jobStatus: "succeeded", podState: "stale" });

        // An earlier version stored such a pod as ready; a sync that fetches nothing corrects it.
        updateCapsuleState(store, CAPSULE_ID, "ready");
        const onNewModel = { ...deps, replacementIdentity: undefined };
        await syncFetchingNothing(onNewModel, keysOf(initial));
        expect(podState()).toEqual({ lifecycle: "stale", answers: false });

        const filled = await applyConnectorSyncRun(onNewModel, {
          runId: "run-filling",
          items: initial,
          enumeratedItemKeys: keysOf(initial),
          deniedItemKeys: [],
          failedItemKeys: [],
        });
        expect(filled.changeSummary.outcome).toBe("succeeded");
        expect(podState()).toEqual({ lifecycle: "ready", answers: true });
      });

      it("needs processing when the only item the moving sync fetched has no text", async () => {
        createJiraShell();
        const initial = await initialJiraSync(countingAdapter());
        loseStoredText();
        const empty = emptyItem(9);

        const result = await applyConnectorSyncRun(movingDeps(answered), {
          runId: "run-with-empty-item",
          items: [empty],
          enumeratedItemKeys: keysOf([...initial, empty]),
          deniedItemKeys: [],
          failedItemKeys: [],
          carriedItemKeys: keysOf(initial),
        });

        expect(result.indexing?.status).toBe("succeeded");
        expect(result.summary.counts.vectorCount).toBe(0);
        expect(podState()).toEqual({ lifecycle: "stale", answers: false });
      });

      it.each([
        { name: "on its own model", moves: false },
        { name: "that also moves the model", moves: true },
      ])(
        "is not made ready by a sync $name that fetched nothing after a failed first index",
        async ({ moves }) => {
          createJiraShell();
          const items = [jiraItem(1, "Never indexed.")];
          await syncRefusingOne(items);
          expect(podState()).toEqual({ lifecycle: "error", answers: false });
          expect(storedPodSummary().counts).toMatchObject({
            documentCount: 1,
            vectorCount: 0,
          });

          await syncFetchingNothing(
            moves ? movingDeps(answered) : indexingDeps(countingAdapter()),
            keysOf(items),
          );

          expect(podState()).toEqual({ lifecycle: "error", answers: false });
        },
      );

      it("needs processing when its only indexed item is gone and the refused one is not delivered", async () => {
        createJiraShell();
        const indexed = jiraItem(1, "Login fails on refresh.");
        const refused = jiraItem(2, "Never indexed.");
        const first = await syncRefusingOne([indexed, refused]);
        expect(first.changeSummary.outcome).toBe("partial");
        expect(podState()).toEqual({ lifecycle: "ready", answers: true });

        const second = await syncFetchingNothing(
          indexingDeps(countingAdapter()),
          keysOf([refused]),
        );

        expect(second.changeSummary).toMatchObject({
          outcome: "partial",
          counts: { removedItems: 1, failedItems: 1 },
        });
        expect(second.summary.counts.vectorCount).toBe(0);
        expect(documentStatuses()).toEqual(["failed"]);
        expect(podState()).toEqual({ lifecycle: "stale", answers: false });

        // An earlier version stored such a pod as ready; a sync that fetches nothing corrects it.
        updateCapsuleState(store, CAPSULE_ID, "ready");
        await syncFetchingNothing(indexingDeps(countingAdapter()), keysOf([refused]));
        expect(podState()).toEqual({ lifecycle: "stale", answers: false });
      });

      it("needs processing when its first sync read one item without text and lost the other", async () => {
        createJiraShell();

        const result = await syncRefusingOne([emptyItem(1), jiraItem(2, "Never indexed.")]);

        expect(result.indexing?.status).toBe("succeeded");
        expect(result.summary.counts.vectorCount).toBe(0);
        expect(documentStatuses()).toEqual(["extracted", "failed"]);
        expect(podState()).toEqual({ lifecycle: "stale", answers: false });
        expect(result.summary.readiness).toBe("stale");
      });

      it("needs processing when a sync that fetched an item removes the last indexed one", async () => {
        createJiraShell();
        const carried = emptyItem(3);
        const refused = jiraItem(2, "Never indexed.");
        await syncRefusingOne([jiraItem(1, "Login fails on refresh."), refused, carried]);
        expect(podState()).toEqual({ lifecycle: "ready", answers: true });
        const added = emptyItem(4);
        const log: KnowledgeLogEvent[] = [];
        const logSink = { write: (event: KnowledgeLogEvent): void => void log.push(event) };

        const result = await applyConnectorSyncRun(
          { ...indexingDeps(countingAdapter()), logSink },
          {
            runId: "run-removing",
            items: [added],
            enumeratedItemKeys: keysOf([refused, added]),
            deniedItemKeys: [],
            failedItemKeys: [],
            carriedItemKeys: keysOf([carried]),
          },
        );

        expect(result.changeSummary).toMatchObject({
          outcome: "succeeded",
          counts: { removedItems: 1 },
        });
        expect(result.summary.counts.vectorCount).toBe(0);
        expect(documentStatuses()).toEqual(["failed", "extracted", "extracted"]);
        expect(podState()).toEqual({ lifecycle: "stale", answers: false });
        // The verified removal changes the live state before the replacements even start.
        expect(log.find((event) => event.op === "indexing.job.finished")?.extra).toMatchObject({
          podState: "stale",
        });
        const settlements = log.filter((event) => event.op === "indexing.pod.state-settled");
        expect(settlements).toMatchObject([
          { correlationId: "run-removing", extra: { podState: "stale" } },
        ]);
        expect(log.findIndex((event) => event.op === "indexing.pod.state-settled")).toBeLessThan(
          log.findIndex((event) => event.op === "indexing.job.received"),
        );
      });
    });
  });
});

describe("resolveConnectorCitationTarget — fail-closed branches", () => {
  it("refuses unknown sources, unknown documents, and items without a webui link", async () => {
    expect(
      resolveConnectorCitationTarget(store, {
        capsuleId: CAPSULE_ID,
        sourceId: SOURCE_ID,
        documentId: "doc-x" as DocumentId,
      }),
    ).toEqual({ ok: false, reason: "source-metadata-unavailable" });

    createShell();
    expect(
      resolveConnectorCitationTarget(store, {
        capsuleId: CAPSULE_ID,
        sourceId: SOURCE_ID,
        documentId: "doc-x" as DocumentId,
      }),
    ).toEqual({ ok: false, reason: "citation-lineage-mismatch" });

    const adapter = countingAdapter();
    const items = [pageItem(1, "content", { webuiPath: undefined })];
    await applyConnectorSyncRun(indexingDeps(adapter), {
      runId: "run-1",
      items,
      enumeratedItemKeys: keysOf(items),
      deniedItemKeys: [],
      failedItemKeys: [],
    });
    const retrieval = await runLocalKnowledgeRetrieval(
      { store, embeddingAdapter: adapter.adapter },
      { text: "content", capsuleId: CAPSULE_ID, topK: 1 },
    );
    const documentId = retrieval.references[0]?.citation.documentId;
    expect(documentId).toBeDefined();
    expect(
      resolveConnectorCitationTarget(store, {
        capsuleId: CAPSULE_ID,
        sourceId: SOURCE_ID,
        documentId: documentId ?? ("" as DocumentId),
      }),
    ).toEqual({ ok: false, reason: "target-unsupported" });
  });
});
