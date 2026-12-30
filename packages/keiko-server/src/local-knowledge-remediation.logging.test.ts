import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
// Remediation reindexes every Local Knowledge capsule after a failed upgrade. It runs unattended,
// with no route, no progress stream and no UI — the path an operator is LEAST able to watch, and
// therefore the one where a silent stall reproduces the original field incident inside the tool
// that exists to recover from it. Both of its composition points are asserted through a line the
// package below emits, never through the argument itself.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  EmbeddingModelIdentity,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  addSourceToCapsule,
  createCapsule,
  getCapsule,
  holdPodForIndexing,
  isPodBeingIndexed,
  openKnowledgeStore,
  persistConnectorSourceMetadata,
  readActiveCentralEmbeddingEpoch,
  resolveKnowledgeStorePath,
  startEmbeddingMigration,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import type {
  GatewayConfig,
  OpenAIEmbeddingBatchOutcome,
  OpenAIEmbeddingBatchRequest,
} from "@oscharko-dev/keiko-model-gateway";
import { DEFAULT_ATLASSIAN_SYNC_BOUNDS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localKnowledgeIndexingRegistry } from "./local-knowledge-indexing-registry.js";
import { createLocalKnowledgeRemediationPort } from "./local-knowledge-remediation.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

const MODEL_ID = "text-embedding-3-small";
const DIMENSIONS = 1536;
const ENDPOINT = "https://gateway.example.test/v1";

const tempDirs: string[] = [];

afterEach(() => {
  localKnowledgeIndexingRegistry.reset();
  resetServerLogger();
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() ?? "", { recursive: true, force: true });
  }
});

function config(): GatewayConfig {
  return {
    providers: [
      {
        modelId: MODEL_ID,
        baseUrl: ENDPOINT,
        apiKey: "redacted",
        timeoutMs: 30_000,
        maxRetries: 1,
        retryBaseDelayMs: 100,
      },
    ],
    capabilities: [
      {
        id: MODEL_ID,
        kind: "embedding",
        contextWindow: 8_191,
        maxOutputTokens: 0,
        toolCalling: false,
        structuredOutput: false,
        streaming: false,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: false,
        costClass: "low",
        latencyClass: "fast",
        throughputHint: "runtime-configured embedding endpoint",
        knownLimitations: [],
        preferredUseCases: ["Embeddings"],
      },
    ],
    circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
  };
}

// Deterministic per-input vectors: the capability probe derives an embedding-space fingerprint
// from four probe inputs, so identical vectors for different inputs would be rejected as a
// degenerate space before any indexing could start.
function vectorFor(input: string): Float32Array {
  let seed = 0;
  for (const character of input) seed = (seed * 31 + (character.codePointAt(0) ?? 0)) % 9973;
  return Float32Array.from({ length: DIMENSIONS }, (_, i) => ((seed + i) % 1000) / 1000);
}

function batchRequest(request: OpenAIEmbeddingBatchRequest): Promise<OpenAIEmbeddingBatchOutcome> {
  return Promise.resolve({
    ok: true as const,
    value: request.inputs.map((input) => ({ vector: vectorFor(input), modelId: MODEL_ID })),
  });
}

function seedCapsuleWithSource(runtimeStateDir: string, docsRoot: string): void {
  const store = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir }),
  });
  const capsuleId = "cap-remediation" as KnowledgeCapsuleId;
  createCapsule(store, {
    id: capsuleId,
    displayName: "Remediation Capsule",
    tags: [],
    retrievalEffort: "default",
    outputMode: "snippets",
    answerGroundingPolicy: "require-citations",
    modelUsePolicy: standardPodModelUsePolicy(),
    embeddingModelIdentity: {
      provider: "openai",
      modelId: MODEL_ID,
      vectorDimensions: DIMENSIONS,
      vectorMetric: "cosine",
    },
    lifecycleState: "ready",
    storageReference: `capsules/${String(capsuleId)}`,
  });
  addSourceToCapsule(store, capsuleId, {
    id: "src-remediation" as KnowledgeSourceId,
    displayName: "Docs",
    tags: [],
    scope: { kind: "folder", rootPath: docsRoot, recursive: true },
  });
  store.close();
}

function seedWorkspace(): { readonly runtimeStateDir: string; readonly docsRoot: string } {
  const runtimeStateDir = mkdtempSync(join(tmpdir(), "keiko-remediation-log-"));
  tempDirs.push(runtimeStateDir);
  const docsRoot = join(runtimeStateDir, "docs");
  mkdirSync(docsRoot, { recursive: true });
  writeFileSync(join(docsRoot, "note.md"), "# Note\n\nOne remediated document.\n", "utf8");
  seedCapsuleWithSource(runtimeStateDir, docsRoot);
  return { runtimeStateDir, docsRoot };
}

function inRemediationStore<T>(runtimeStateDir: string, work: (store: KnowledgeStore) => T): T {
  const store = openKnowledgeStore({ dbPath: resolveKnowledgeStorePath({ runtimeStateDir }) });
  try {
    return work(store);
  } finally {
    store.close();
  }
}

function remediatedPod(runtimeStateDir: string): EmbeddingModelIdentity | undefined {
  return inRemediationStore(
    runtimeStateDir,
    (store) => getCapsule(store, "cap-remediation" as KnowledgeCapsuleId)?.embeddingModelIdentity,
  );
}

function completeSearchModelChange(runtimeStateDir: string): void {
  inRemediationStore(runtimeStateDir, (store) => {
    const epoch = readActiveCentralEmbeddingEpoch(store) + 1;
    store._internal.db
      .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES (:k, :v)")
      .run({
        k: "central_embedding:active",
        v: JSON.stringify({ modelId: MODEL_ID, provider: "openai", epoch }),
      });
  });
}

function repairPort(
  runtimeStateDir: string,
  dimensions: number,
  onProbe?: () => void,
): ReturnType<typeof createLocalKnowledgeRemediationPort> {
  const answer = (input: string): { vector: Float32Array; modelId: string } => ({
    vector: vectorFor(input).slice(0, dimensions),
    modelId: MODEL_ID,
  });
  return createLocalKnowledgeRemediationPort({
    runtimeStateDir,
    currentConfig: () => config(),
    env: {},
    embeddingRequest: (request) =>
      Promise.resolve({ ok: true as const, value: answer(request.input) }),
    embeddingBatchRequest: (request) => {
      onProbe?.();
      return Promise.resolve({ ok: true as const, value: request.inputs.map(answer) });
    },
  });
}

function capture(): BufferedServerLogSink {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  return sink;
}

describe("local knowledge remediation wires the process activity log", () => {
  it("reads scans with the configured text recognition", async () => {
    const { runtimeStateDir, docsRoot } = seedWorkspace();
    writeFileSync(join(docsRoot, "board.png"), Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1]));
    const port = createLocalKnowledgeRemediationPort({
      runtimeStateDir,
      currentConfig: () => config(),
      env: {
        KEIKO_LOCAL_KNOWLEDGE_OCR_ENGINE: "tesseract",
        KEIKO_LOCAL_KNOWLEDGE_OCR_TESSERACT_BIN: join(runtimeStateDir, "no-such-tesseract"),
      },
      embeddingRequest: (request) =>
        Promise.resolve({
          ok: true as const,
          value: { vector: vectorFor(request.input), modelId: MODEL_ID },
        }),
      embeddingBatchRequest: batchRequest,
    });
    const sink = capture();

    await port.reindexAll();

    const failed = sink.events.find((event) => event.op === "indexing.document.extraction-failed");
    expect(failed?.extra?.recognitionRefusal).toBe("engine-error");
  });

  it("puts the reindex run's embedding flush on the record", async () => {
    const { runtimeStateDir } = seedWorkspace();
    const port = createLocalKnowledgeRemediationPort({
      runtimeStateDir,
      currentConfig: () => config(),
      env: {},
      embeddingRequest: (request) =>
        Promise.resolve({
          ok: true as const,
          value: { vector: vectorFor(request.input), modelId: MODEL_ID },
        }),
      embeddingBatchRequest: batchRequest,
    });
    const sink = capture();

    const result = await port.reindexAll();

    expect(result.status).toBe("completed");
    // `runIndexingJob` without `logSink` writes nothing at all, so an unattended remediation
    // that stalls mid-flush leaves the same blank window as the original incident.
    const embeddingLines = sink.events.filter((event) => event.category === "embedding");
    expect(embeddingLines.length).toBeGreaterThan(0);
  });

  it.each([false, true])(
    "repairs a connector only from stored text and keeps its last index if unreadable (%s)",
    async (missing) => {
      const { runtimeStateDir, docsRoot } = seedWorkspace();
      const port = repairPort(runtimeStateDir, DIMENSIONS);
      const initial = await port.reindexAll();
      expect(initial.scope.vectors).toBeGreaterThan(0);
      rmSync(docsRoot, { recursive: true });
      inRemediationStore(runtimeStateDir, (store) => {
        persistConnectorSourceMetadata(
          store,
          "cap-remediation" as KnowledgeCapsuleId,
          "src-remediation" as KnowledgeSourceId,
          {
            provider: "confluence",
            connectorId: "cred-remediation",
            baseUrl: "https://tenant.example",
            scopeKeys: ["DOCS"],
            bounds: DEFAULT_ATLASSIAN_SYNC_BOUNDS,
          },
        );
        if (missing) {
          store._internal.db.exec("UPDATE chunks SET augmented_text = NULL, context_prefix = NULL");
          store._internal.db.exec("DELETE FROM document_texts");
        }
      });
      const before = port.inspect();
      expect(before.vectors).toBe(initial.scope.vectors);
      const model = remediatedPod(runtimeStateDir);
      const capsuleId = "cap-remediation" as KnowledgeCapsuleId;
      const release = holdPodForIndexing(capsuleId);
      try {
        expect((await port.reindexAll()).status).toBe("failed");
        expect(port.inspect()).toEqual(before);
      } finally {
        release();
      }
      const held: boolean[] = [];
      const result = await repairPort(runtimeStateDir, 768, () => {
        held.push(isPodBeingIndexed(capsuleId));
      }).reindexAll();
      expect(isPodBeingIndexed(capsuleId)).toBe(false);
      if (!missing) expect(held).toContain(true);
      expect(result.scope).toEqual(before);
      expect(result.status).toBe(missing ? "failed" : "completed");
      if (missing) {
        expect(result.message).toMatch(/sync a new pod/iu);
        expect(result.needsConnectorSync).toBe(1);
        expect(remediatedPod(runtimeStateDir)).toEqual(model);
      } else {
        expect(remediatedPod(runtimeStateDir)?.vectorDimensions).toBe(768);
      }
    },
  );

  it("renews the index from stored text without rereading the file", async () => {
    const { runtimeStateDir } = seedWorkspace();
    const port = createLocalKnowledgeRemediationPort({
      runtimeStateDir,
      currentConfig: () => config(),
      env: {},
      embeddingRequest: (request) =>
        Promise.resolve({
          ok: true as const,
          value: { vector: vectorFor(request.input), modelId: MODEL_ID },
        }),
      embeddingBatchRequest: batchRequest,
    });
    const sink = capture();

    const result = await port.reindexAll();

    expect(result.status).toBe("completed");
    // It renews the index from the stored text: without text recognition here, a scan that is read
    // again would give none (FU-1219-27.6).
    const started = sink.events.find((event) => event.op === "indexing.job.started");
    expect(started?.extra).toMatchObject({ force: true, rereadUnchanged: false });
  });

  // Repair keeps the pod on its own model and publishes the identity it verified with the finished
  // run. A change of the search model that completes while the repair checks its model wins over it.
  it("publishes the verified identity, unless the search model changed during the check", async () => {
    const { runtimeStateDir } = seedWorkspace();
    const repair = async (dimensions: number, onProbe: () => void): Promise<string> =>
      (await repairPort(runtimeStateDir, dimensions, onProbe).reindexAll()).status;

    expect(await repair(DIMENSIONS, () => undefined)).toBe("completed");
    const verified = remediatedPod(runtimeStateDir);
    expect(verified?.embeddingSpaceFingerprint).toMatch(/^keiko-embedding-space-fingerprint-v1:/u);

    expect(
      await repair(768, () => {
        completeSearchModelChange(runtimeStateDir);
      }),
    ).toBe("failed");
    expect(remediatedPod(runtimeStateDir)).toEqual(verified);
  });

  // FU-1223-04.5: the repair takes the pod before it checks the model, so no other run starts meanwhile.
  it("runs one of two repairs of a pod and records why the other did not run", async () => {
    const { runtimeStateDir } = seedWorkspace();
    const port = createLocalKnowledgeRemediationPort({
      runtimeStateDir,
      currentConfig: () => config(),
      env: {},
      embeddingRequest: (request) =>
        Promise.resolve({
          ok: true as const,
          value: { vector: vectorFor(request.input), modelId: MODEL_ID },
        }),
      embeddingBatchRequest: batchRequest,
    });
    const sink = capture();

    const results = await Promise.all([port.reindexAll(), port.reindexAll()]);

    expect(results.map((result) => result.status)).toEqual(["completed", "failed"]);
    expect(sink.events.filter((event) => event.op === "indexing.job.received")).toHaveLength(1);
    expect(sink.events.find((event) => event.op === "indexing.start.refused")).toMatchObject({
      errorKind: "conflict",
      extra: { reason: "run-already-starting" },
    });
    expect((await port.reindexAll()).status).toBe("completed");
  });

  it("puts a rejected capability probe on the record through the real embedding transport", async () => {
    const { runtimeStateDir } = seedWorkspace();
    // No embedding seams: the port composes the REAL `requestOpenAIEmbedding`/`...Batch` pair and
    // only the transport is replaced, so every line below is written by `keiko-model-gateway`
    // and reaches the sink solely through the adapter's `log` default.
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}", { status: 503 })));
    const port = createLocalKnowledgeRemediationPort({
      runtimeStateDir,
      currentConfig: () => config(),
      env: {},
    });
    const sink = capture();

    const result = await port.reindexAll();

    expect(result.status).toBe("failed");
    expect(
      sink.events.find((event) => event.category === "embedding" && event.status === 503),
    ).toBeDefined();
  });

  // FU-1219-20.2: after an update the central search model may no longer be the pod's. A pod left on
  // its old model answers no question, so the offered re-index moves it.
  it.each([false, true])(
    "moves a pod onto the central search model, unless a change of it is open (%s)",
    async (changeOpen) => {
      const { runtimeStateDir } = seedWorkspace();
      const central = "text-embedding-3-large";
      const base = config();
      const both: GatewayConfig = {
        ...base,
        providers: [
          ...base.providers,
          ...base.providers.map((provider) => ({ ...provider, modelId: central })),
        ],
        capabilities: [
          ...(base.capabilities ?? []),
          ...(base.capabilities ?? []).map((capability) => ({ ...capability, id: central })),
        ],
      };
      inRemediationStore(runtimeStateDir, (store) => {
        store._internal.db
          .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES (:k, :v)")
          .run({
            k: "central_embedding:active",
            v: JSON.stringify({ modelId: central, provider: "openai", epoch: 1 }),
          });
      });
      const skipped: string[] = [];
      const port = createLocalKnowledgeRemediationPort({
        runtimeStateDir,
        currentConfig: () => both,
        env: {},
        diagnostics: {
          record: (entry) => {
            skipped.push(entry.errorClass);
          },
        },
        embeddingRequest: (request) =>
          Promise.resolve({
            ok: true as const,
            value: { vector: vectorFor(request.input), modelId: request.modelId },
          }),
        embeddingBatchRequest: (request) =>
          Promise.resolve({
            ok: true as const,
            value: request.inputs.map((input) => ({
              vector: vectorFor(input),
              modelId: request.modelId,
            })),
          }),
      });

      const before = remediatedPod(runtimeStateDir);
      const openChange = (): void => {
        inRemediationStore(runtimeStateDir, (store) => {
          if (before === undefined) throw new TypeError("expected the pod");
          startEmbeddingMigration(store, { ...before, modelId: central }, [
            { capsuleId: "cap-remediation" as KnowledgeCapsuleId, choice: "reindex" },
          ]);
        });
      };
      if (changeOpen) openChange();

      const result = await port.reindexAll();
      expect(result.status).toBe(changeOpen ? "failed" : "completed");
      expect(result.blockedByModelChange).toBe(changeOpen ? 1 : undefined);
      if (changeOpen) expect(result.message).toMatch(/finish.*search model/iu);
      expect(remediatedPod(runtimeStateDir)?.modelId).toBe(changeOpen ? MODEL_ID : central);
      expect(skipped).toEqual(changeOpen ? ["SearchModelChangeOpen"] : []);
    },
  );
});
