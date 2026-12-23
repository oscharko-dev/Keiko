// Document corpus lab (#4836): one measured indexing job, run in its own Node process.
//
// The parent starts this file with the peak-memory reporter preloaded and a job spec path as the
// only argument. The job indexes the spec's folder through the product's own `runIndexingJob`,
// composed like `buildIndexingOptions` in `packages/keiko-server/src/local-knowledge-handlers.ts`:
// the default parser registry, the progressive PDF extractor, the default large-document policy and
// `nodeWorkspaceFs`. Two deliberate differences, stated in every result: OCR is off
// (`nullOcrAdapter`), and the embedding function is the package's deterministic local
// `scriptedAdapter`, so no model and no network is needed. Network access is refused in this
// process before any product code loads.
//
// Every product event and activity line is a heartbeat to the parent, which classifies a job that
// sends none for its stated time as a hang. The result is written to the spec's result file.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { createDocumentTracker, mergeResumed } from "./outcome.mjs";

const CAPSULE_ID = "document-corpus-lab";
const SOURCE_ID = "document-corpus-lab-source";

// The embedding identity of the package's own test adapter; the vectors are deterministic.
export const LAB_EMBEDDING_IDENTITY = Object.freeze({
  provider: "openai",
  modelId: "text-embedding-3-small",
  vectorDimensions: 1536,
  vectorMetric: "cosine",
  normalization: "l2",
  instructionVersion: "keiko-embedding-input-v1",
  embeddingSpaceFingerprint: "keiko-embedding-space-fingerprint-v1:3ff5f7fb35874f7a6b414af6",
});

export const NETWORK_REFUSED_MESSAGE = "network access is refused inside the document corpus lab";

/** Replaces global fetch so any attempt to reach the network fails loudly inside a job. */
export function refuseNetwork(target = globalThis) {
  target.fetch = () => {
    throw new Error(NETWORK_REFUSED_MESSAGE);
  };
}

/** Loads the product modules the job composes, through their public exports only. */
export async function loadProduct() {
  const [lk, testing, contracts, policy, workspace] = await Promise.all([
    import("@oscharko-dev/keiko-local-knowledge"),
    import("@oscharko-dev/keiko-local-knowledge/testing"),
    import("@oscharko-dev/keiko-contracts"),
    import("@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy"),
    import("@oscharko-dev/keiko-workspace/internal/fs"),
  ]);
  return { lk, testing, contracts, policy, workspace };
}

function capsuleInput(product) {
  return {
    id: CAPSULE_ID,
    displayName: "Document corpus lab",
    tags: [],
    retrievalEffort: "default",
    outputMode: "answers",
    answerGroundingPolicy: "require-citations",
    modelUsePolicy: product.policy.standardPodModelUsePolicy(),
    embeddingModelIdentity: LAB_EMBEDDING_IDENTITY,
    lifecycleState: "draft",
    storageReference: "document-corpus-lab/capsule",
  };
}

/** Opens a fresh store with one capsule and one folder source over the spec's documents. */
export function prepareStore(product, spec) {
  mkdirSync(spec.storeDir, { recursive: true });
  const store = product.lk.openKnowledgeStore({ dbPath: join(spec.storeDir, "knowledge.sqlite") });
  product.lk.createCapsule(store, capsuleInput(product));
  product.lk.addSourceToCapsule(store, CAPSULE_ID, {
    id: SOURCE_ID,
    displayName: "corpus",
    tags: [],
    scope: { kind: "folder", rootPath: spec.docsDir, recursive: false },
  });
  return store;
}

async function indexingOptions(product, store, { signal, onActivity, resume }) {
  const { lk, testing, contracts, workspace } = product;
  const ocr = lk.nullOcrAdapter;
  const extractionCapabilities = await lk.discoverExtractionCapabilities({ ocr });
  return {
    capsuleId: CAPSULE_ID,
    parserRegistry: lk.createDefaultParserRegistry({ ocrAdapter: ocr }),
    workspaceFs: workspace.nodeWorkspaceFs,
    embeddingAdapter: testing.scriptedAdapter({ identity: LAB_EMBEDDING_IDENTITY }),
    logSink: { write: () => onActivity() },
    store,
    force: false,
    largeDocumentPolicy: contracts.DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
    extractionCapabilities,
    progressiveExtractors: [
      lk.createProgressivePdfExtractor({
        ocr: { status: extractionCapabilities.ocr, ocrPage: ocr.ocrPage },
      }),
    ],
    ...(resume ? { resume: true } : {}),
    signal,
  };
}

function jobSummary(result) {
  if (result === undefined) return { status: "no-terminal-event" };
  return {
    status: result.status,
    totalDocuments: result.totalDocuments,
    processedDocuments: result.processedDocuments,
    failedDocuments: result.failedDocuments,
    skippedDocuments: result.skippedDocuments,
    vectorsPersisted: result.vectorsPersisted,
    lastErrorCode: result.lastError?.code ?? null,
  };
}

/**
 * Runs one `runIndexingJob` to its end. A throw that escapes the product's iterator is recorded by
 * its error name only, as a finding; it never stops the lab.
 */
export async function runOnce(product, store, { heartbeat, cancelAfter, resume }) {
  const tracker = createDocumentTracker();
  const controller = new globalThis.AbortController();
  const options = await indexingOptions(product, store, {
    signal: controller.signal,
    onActivity: heartbeat,
    resume,
  });
  let terminal;
  let escaped = null;
  try {
    for await (const event of product.lk.runIndexingJob(options)) {
      heartbeat();
      tracker.observe(event);
      if (event.kind.startsWith("job-") && event.kind !== "job-started") terminal = event.result;
      if (cancelAfter !== undefined && tracker.settledCount() >= cancelAfter) controller.abort();
    }
  } catch (error) {
    escaped = error instanceof Error ? error.name : "non-error-throw";
  }
  const notRunning = product.lk.findResumableJob(store, CAPSULE_ID) === undefined;
  return { job: jobSummary(terminal), escaped, notRunning, documents: tracker.snapshot() };
}

function podCounts(product, store) {
  const capsule = product.lk.getCapsule(store, CAPSULE_ID);
  const counts = product.lk.buildKnowledgePodSummary(store, capsule).counts;
  return {
    documentCount: counts.documentCount,
    chunkCount: counts.chunkCount,
    vectorCount: counts.vectorCount,
  };
}

async function runCancelResume(product, spec, heartbeat) {
  let store = prepareStore(product, spec);
  const cancelled = await runOnce(product, store, { heartbeat, cancelAfter: spec.cancelAfter });
  store.close();
  // A new handle, as after a restart: the resumed run reads only what the store kept.
  store = product.lk.openKnowledgeStore({ dbPath: join(spec.storeDir, "knowledge.sqlite") });
  const resumed = await runOnce(product, store, { heartbeat, resume: true });
  const counts = podCounts(product, store);
  store.close();
  return {
    mode: spec.mode,
    cancelled: { job: cancelled.job, escaped: cancelled.escaped, notRunning: cancelled.notRunning },
    resumed: { job: resumed.job, escaped: resumed.escaped, notRunning: resumed.notRunning },
    documents: mergeResumed(cancelled.documents, resumed.documents),
    counts,
  };
}

/** Runs the job the spec describes and returns its body-free result. */
export async function runJobSpec(spec, { product, heartbeat = () => undefined }) {
  if (spec.mode === "cancel-resume") return await runCancelResume(product, spec, heartbeat);
  const store = prepareStore(product, spec);
  const run = await runOnce(product, store, { heartbeat });
  const counts = podCounts(product, store);
  store.close();
  return { mode: spec.mode, ...run, counts };
}

// Exit code of a job whose own setup failed (store, capsule, product modules): a lab failure, never
// a document finding.
export const BENCH_ERROR_EXIT = 3;
const HEARTBEAT_INTERVAL_MS = 1000;

/** Sends at most one progress message per interval, so a busy job cannot flood the channel. */
export function throttledHeartbeat(send, now = Date.now) {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    const current = now();
    if (current - last < HEARTBEAT_INTERVAL_MS) return;
    last = current;
    send({ type: "progress" });
  };
}

async function main(specPath) {
  refuseNetwork();
  const spec = JSON.parse(readFileSync(specPath, "utf8"));
  const send = (message) => process.send?.(message);
  let result;
  try {
    const product = await loadProduct();
    result = await runJobSpec(spec, { product, heartbeat: throttledHeartbeat(send) });
  } catch (error) {
    writeFileSync(spec.resultPath, JSON.stringify({ benchError: error?.name ?? "unknown" }));
    process.exit(BENCH_ERROR_EXIT);
  }
  writeFileSync(spec.resultPath, JSON.stringify(result));
  send({ type: "done" });
  process.exit(0);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2]);
}
