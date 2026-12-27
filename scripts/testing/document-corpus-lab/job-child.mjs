// Document corpus lab (#4836): one measured indexing job, run in its own Node process.
//
// The parent starts this file with the peak-memory reporter preloaded and a job spec path as the
// only argument. The job indexes the spec's folder through the product's own `runIndexingJob`,
// composed like `buildIndexingOptions` in `packages/keiko-server/src/local-knowledge-handlers.ts`:
// the default parser registry, the progressive PDF extractor, the default large-document policy and
// `nodeWorkspaceFs`. The differences from the server are stated in every result (`SETUP` in
// cli.mjs) and in docs/qa/document-corpus-lab.md: OCR is off (`nullOcrAdapter`), the embedding
// function is the package's deterministic local `scriptedAdapter` with an array batch port like the
// server's, so indexing takes the same shared flush lane; the store is encrypted with a fixed lab
// key instead of the vault key; there is no audit sink, the log
// sink only feeds the heartbeat, and resume is a plain `resume: true` on a reopened store. The global
// `fetch` is replaced before any product code loads, so the product's own network path fails loudly;
// nothing in the job needs the network.
//
// Only the lab's own failures end the child with BENCH_ERROR_EXIT: setup (product modules, store,
// capsule, extraction capabilities, and building a run's options, which the resumed run repeats
// unchanged) and a fault in the lab's own tracking; a spec it cannot read or a result it cannot write
// ends it with LAB_IO_EXIT, announced first as `lab-io`. What
// the product does once a `runIndexingJob` has started, and every store step after it, is a finding
// of that job: a throw from its iterator as `escaped`, an event the lab cannot read in
// `malformedEvents`, a later step by name in `afterJobErrors`. Every product event before the
// job's end, readable or not, and every activity line is a heartbeat to the parent, which classifies a job that sends none for its stated time as a
// hang. Its `indexing` message, sent right before each `runIndexingJob`, tells the parent that the
// lab's own setup is done, so an exit or silence before the first one is the lab's failure. The result is written to the spec's result file.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setInterval } from "node:timers";
import { pathToFileURL } from "node:url";

import {
  TERMINAL_KINDS,
  createDocumentTracker,
  eventFlaw,
  mergeResumed,
  safeCause,
  safeErrorName,
} from "./outcome.mjs";

const CAPSULE_ID = "document-corpus-lab";

// The server opens every knowledge store encrypted (`encrypted-key-provider` with the vault key), and
// the store takes its sealed-span and sealed-label code only then. The lab does the same with a fixed
// key derived from a public label: no secret, every run the same.
const LAB_STORE_KEY = new Uint8Array(
  createHash("sha256").update("keiko document corpus lab").digest(),
);

/** Store open options like the server's: encrypted through a key provider. */
export function labStoreOptions(dbPath) {
  return {
    dbPath,
    protection: {
      mode: "encrypted-key-provider",
      keyProvider: { providerId: "document-corpus-lab", resolveKey: () => LAB_STORE_KEY },
    },
  };
}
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

/** Replaces the global fetch, the product's network path, so a call to it fails loudly in a job. */
export function refuseNetwork(target = globalThis) {
  target.fetch = () => {
    throw new Error(NETWORK_REFUSED_MESSAGE);
  };
}

// Every export the job composes, by module. A package root may export a name as a type only, so a
// value read from the wrong entry would be `undefined` and the job would silently leave the server's
// setup: each one is checked before any job runs.
export const COMPOSED_EXPORTS = Object.freeze({
  lk: [
    "addSourceToCapsule",
    "buildKnowledgePodSummary",
    "createCapsule",
    "createDefaultParserRegistry",
    "createProgressivePdfExtractor",
    "discoverExtractionCapabilities",
    "findResumableJob",
    "getCapsule",
    "nullOcrAdapter",
    "openKnowledgeStore",
    "runIndexingJob",
  ],
  testing: ["scriptedAdapter"],
  largeDocument: ["DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY"],
  policy: ["standardPodModelUsePolicy"],
  workspace: ["nodeWorkspaceFs"],
});

/** The composed exports a loaded product lacks, as `<module>.<name>`; empty when all are there. */
export function missingExports(product) {
  return Object.entries(COMPOSED_EXPORTS).flatMap(([module, names]) =>
    names
      .filter((name) => product[module]?.[name] === undefined)
      .map((name) => `${module}.${name}`),
  );
}

/**
 * Loads the product modules the job composes, through their public exports only, from the same
 * entries the server imports them from. A missing export is the lab's failure, before any job runs.
 */
export async function loadProduct() {
  const [lk, testing, largeDocument, policy, workspace] = await Promise.all([
    import("@oscharko-dev/keiko-local-knowledge"),
    import("@oscharko-dev/keiko-local-knowledge/testing"),
    import("@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document"),
    import("@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy"),
    import("@oscharko-dev/keiko-workspace/internal/fs"),
  ]);
  return checkedProduct({ lk, testing, largeDocument, policy, workspace });
}

/** The loaded product when every composed export is there; otherwise the lab's failure. */
export function checkedProduct(product) {
  const missing = missingExports(product);
  if (missing.length > 0) throw new Error(`product exports missing: ${missing.join(", ")}`);
  return product;
}

function capsuleInput(product) {
  return {
    id: CAPSULE_ID,
    displayName: "Document corpus lab",
    tags: [],
    retrievalEffort: "default",
    // The server's output mode for a new pod; indexing does not read it. The pod's other differences
    // from the server's (identity, id, storage reference, no audit sink) are stated in SETUP.
    outputMode: "snippets",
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
  const store = product.lk.openKnowledgeStore(
    labStoreOptions(join(spec.storeDir, "knowledge.sqlite")),
  );
  product.lk.createCapsule(store, capsuleInput(product));
  product.lk.addSourceToCapsule(store, CAPSULE_ID, {
    id: SOURCE_ID,
    displayName: "corpus",
    tags: [],
    scope: { kind: "folder", rootPath: spec.docsDir, recursive: false },
  });
  return store;
}

/** The extraction capabilities the server discovers once; part of the job's setup. */
export async function discoverCapabilities(product) {
  return await product.lk.discoverExtractionCapabilities({ ocr: product.lk.nullOcrAdapter });
}

/**
 * The package's deterministic `scriptedAdapter` with the array batch port the server's adapter always
 * has (`requestBatch`). The product embeds through the shared flush window only when that port
 * exists, so without it every job would take a lane production never uses.
 */
export function labEmbeddingAdapter(testing, onRequest = () => undefined) {
  const base = testing.scriptedAdapter({ identity: LAB_EMBEDDING_IDENTITY });
  return {
    ...base,
    request: (request) => {
      onRequest();
      return base.request(request);
    },
    requestBatch: async (request) => {
      onRequest();
      const { inputs, ...rest } = request;
      const outcomes = await Promise.all(inputs.map((input) => base.request({ ...rest, input })));
      const failed = outcomes.find((outcome) => !outcome.ok);
      if (failed !== undefined) return failed;
      return { ok: true, value: outcomes.map((outcome) => outcome.value) };
    },
  };
}

/** The options of one `runIndexingJob`, composed like the server's `buildIndexingOptions`. */
export function indexingOptions(product, store, options) {
  const { signal, onActivity, onEmbeddingRequest, resume, extractionCapabilities } = options;
  const { lk, testing, largeDocument, workspace } = product;
  const ocr = lk.nullOcrAdapter;
  return {
    capsuleId: CAPSULE_ID,
    parserRegistry: lk.createDefaultParserRegistry({ ocrAdapter: ocr }),
    workspaceFs: workspace.nodeWorkspaceFs,
    embeddingAdapter: labEmbeddingAdapter(testing, onEmbeddingRequest),
    logSink: { write: () => onActivity() },
    store,
    force: false,
    largeDocumentPolicy: largeDocument.DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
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
    lastErrorCode: result.lastError?.code === undefined ? null : safeCause(result.lastError.code),
  };
}

// The name of a thrown value, untrusted product output: a value the lab cannot even inspect (a revoked
// proxy, a name getter that throws) is `unreadable-error`, never a fault of the lab.
function errorName(error) {
  try {
    return error instanceof Error ? safeErrorName(error.name) : "non-error-throw";
  } catch {
    return "unreadable-error";
  }
}

// The product's iterator for one job, or the name of what its start threw: the job's `escaped`.
function startIterator(product, jobOptions) {
  try {
    return { iterator: product.lk.runIndexingJob(jobOptions)[Symbol.asyncIterator]() };
  } catch (error) {
    return { escaped: errorName(error) };
  }
}

/** Runs one step after a job has started; a throw becomes a finding of that job, never a lab failure. */
export function afterJob(errors, step, fn) {
  try {
    return fn();
  } catch (error) {
    errors.push(`${step}:${errorName(error)}`);
    return null;
  }
}

// Tracks one readable event, remembers the job's end, and sends the cancel once, when enough
// documents settled.
function observeEvent(watch, event) {
  watch.tracker.observe(event);
  if (TERMINAL_KINDS.has(event.kind)) watch.terminal = event.result;
  if (watch.cancelAfter === undefined || watch.controller.signal.aborted) return;
  if (watch.tracker.settledCount() >= watch.cancelAfter) {
    watch.controller.abort();
    watch.seenAtAbort = watch.tracker.seenCount();
  }
}

// What one run watches: its tracker, its cancel and the work the product starts after the cancel.
function startWatch(tracker, cancelAfter) {
  const controller = new globalThis.AbortController();
  const watch = {
    tracker,
    controller,
    cancelAfter,
    terminal: undefined,
    seenAtAbort: undefined,
    embeddingAfterAbort: 0,
  };
  watch.onEmbeddingRequest = () => {
    if (controller.signal.aborted) watch.embeddingAfterAbort += 1;
  };
  return watch;
}

// The body-free record of one run.
function runRecord(watch, { escaped, malformed, notRunning }) {
  const { tracker, controller } = watch;
  return {
    job: jobSummary(watch.terminal),
    escaped,
    malformedEvents: [...malformed].sort(),
    // Whether the lab sent the cancel, so a run that ignored it is told apart from one never asked.
    abortSent: controller.signal.aborted,
    // Documents the job first reported after the cancel: work it started although asked to stop.
    startedAfterAbort:
      watch.seenAtAbort === undefined ? 0 : tracker.seenCount() - watch.seenAtAbort,
    // Documents the lab saw settle, checked against the product's own counters.
    settledSeen: tracker.settledCount(),
    // Embedding requests after the cancel: a group the product started although asked to stop.
    embeddingAfterAbort: watch.embeddingAfterAbort,
    notRunning,
    documents: tracker.snapshot(),
    names: tracker.names(),
  };
}

/**
 * Reads one step of the product's iterator into plain data the lab owns. The product's events are
 * plain records; a step or event the lab cannot read that way (a getter that throws, a revoked proxy,
 * a value that is not plain data) is the job's `malformed-event:unreadable` finding, so the lab's own
 * checks and tracking run only on its copy and a fault there stays a lab failure.
 */
export function readStep(step) {
  try {
    if (step.done === true) return { done: true };
    return { done: false, event: globalThis.structuredClone(step.value) };
  } catch {
    return { done: false };
  }
}

/**
 * Runs one `runIndexingJob` to its end. A throw that escapes the product's iterator is recorded by
 * its error name only, as a finding; it never stops the lab. `names` seeds the document names a
 * previous run on the same store learned, because the product names a skipped document only by id.
 */
export async function runOnce(product, store, options) {
  const { heartbeat, cancelAfter, resume, extractionCapabilities, names, errors } = options;
  const { onIndexing = () => undefined, placed } = options;
  const watch = startWatch(createDocumentTracker({ names, placed }), cancelAfter);
  const jobOptions = indexingOptions(product, store, {
    signal: watch.controller.signal,
    onEmbeddingRequest: watch.onEmbeddingRequest,
    onActivity: heartbeat,
    resume,
    extractionCapabilities,
  });
  const malformed = new Set();
  let escaped = null;
  // Only the product's own iterator is guarded: a throw from it is the job's `escaped` finding, and
  // an event the lab cannot read is a `malformed-event` finding, while a fault in the lab's own
  // tracking ends the child as a lab failure instead of blaming the product. The `indexing`
  // message is written to the channel before any product code of the job runs.
  await onIndexing();
  const started = startIterator(product, jobOptions);
  const { iterator } = started;
  if (iterator === undefined) escaped = started.escaped;
  while (iterator !== undefined) {
    let step;
    try {
      step = await iterator.next(); // NOSONAR typescript:S9382 -- the product yields one event at a time.
    } catch (error) {
      escaped = errorName(error);
      break;
    }
    const read = readStep(step);
    if (read.done) break;
    // Every event before the job's end is progress, readable or not. Nothing may follow the end: an
    // event after it is the job's finding too, and no progress, so a product that keeps yielding
    // after its end stalls into a hang instead of running forever.
    const ended = watch.terminal !== undefined;
    if (!ended) heartbeat();
    if (read.event === undefined) {
      malformed.add("malformed-event:unreadable");
      continue;
    }
    const flaw = ended ? "malformed-event:after-end" : eventFlaw(read.event);
    if (flaw === null) observeEvent(watch, read.event);
    else malformed.add(flaw);
  }
  const notRunning = afterJob(
    errors,
    "find-resumable-job",
    () => product.lk.findResumableJob(store, CAPSULE_ID) === undefined,
  );
  return runRecord(watch, { escaped, malformed, notRunning });
}

class MalformedCounts extends Error {
  name = "MalformedCounts";
}

export function podCounts(product, store) {
  const capsule = product.lk.getCapsule(store, CAPSULE_ID);
  const counts = product.lk.buildKnowledgePodSummary(store, capsule).counts;
  // Product output: counts that are not whole numbers are that step's named finding.
  const keys = ["documentCount", "chunkCount", "vectorCount"];
  if (!keys.every((key) => Number.isInteger(counts?.[key]) && counts[key] >= 0)) {
    throw new MalformedCounts();
  }
  return {
    documentCount: counts.documentCount,
    chunkCount: counts.chunkCount,
    vectorCount: counts.vectorCount,
  };
}

function runSummary(run) {
  return {
    job: run.job,
    escaped: run.escaped,
    malformedEvents: run.malformedEvents,
    abortSent: run.abortSent,
    startedAfterAbort: run.startedAfterAbort,
    settledSeen: run.settledSeen,
    embeddingAfterAbort: run.embeddingAfterAbort,
    notRunning: run.notRunning,
  };
}

async function runCancelResume(product, spec, setup) {
  const errors = [];
  const first = prepareStore(product, spec);
  const base = { ...setup, errors };
  const cancelled = await runOnce(product, first, { ...base, cancelAfter: spec.cancelAfter });
  afterJob(errors, "store-close", () => first.close());
  // A new handle, as after a restart: the resumed run reads only what the store kept.
  const store = afterJob(errors, "store-reopen", () =>
    product.lk.openKnowledgeStore(labStoreOptions(join(spec.storeDir, "knowledge.sqlite"))),
  );
  if (store === null) {
    const documents = cancelled.documents;
    return {
      mode: spec.mode,
      cancelled: runSummary(cancelled),
      resumed: null,
      documents,
      counts: null,
      afterJobErrors: errors,
    };
  }
  const resumed = await runOnce(product, store, { ...base, resume: true, names: cancelled.names });
  const counts = afterJob(errors, "pod-summary", () => podCounts(product, store));
  afterJob(errors, "store-close", () => store.close());
  return {
    mode: spec.mode,
    cancelled: runSummary(cancelled),
    resumed: runSummary(resumed),
    // The merge below keeps the first run's state for these, so their silence is a problem of its own.
    resumeUnreported: [...setup.placed]
      .filter((name) => resumed.documents[name] === undefined)
      .sort(),
    documents: mergeResumed(cancelled.documents, resumed.documents),
    counts,
    afterJobErrors: errors,
  };
}

/** Runs the job the spec describes and returns its body-free result. */
export async function runJobSpec(
  spec,
  { product, heartbeat = () => undefined, onIndexing = () => undefined },
) {
  const extractionCapabilities = await discoverCapabilities(product);
  // The files the lab placed: an event naming any other file is unattributed.
  const placed = new Set(readdirSync(spec.docsDir));
  const setup = { heartbeat, extractionCapabilities, onIndexing, placed };
  if (spec.mode === "cancel-resume") return await runCancelResume(product, spec, setup);
  const errors = [];
  const store = prepareStore(product, spec);
  const { names, ...run } = await runOnce(product, store, { ...setup, errors });
  const counts = afterJob(errors, "pod-summary", () => podCounts(product, store));
  afterJob(errors, "store-close", () => store.close());
  return { mode: spec.mode, ...run, counts, afterJobErrors: errors };
}

// Exit code of a job whose own setup failed (store, capsule, product modules): a lab failure, never
// a document finding.
export const BENCH_ERROR_EXIT = 3;
// The job could not read its spec or write its result (a full disk, a locked file): a lab failure
// even though no record could be written. 74 is EX_IOERR; Node and native crashes do not use it.
export const LAB_IO_EXIT = 74;

// Sends a lifecycle message and waits until it is written to the channel (at once without one); the
// parent reads it before the child's close event.
function announce(type) {
  return new Promise((resolve) => (process.send ? process.send({ type }, resolve) : resolve()));
}

// Exits with LAB_IO_EXIT, said first over the channel: the parent counts the code as the lab's only
// with the message, so a product or native exit that happens to use 74 stays a crash.
async function exitLabIo() {
  await announce("lab-io");
  process.exit(LAB_IO_EXIT);
}

function readSpec(specPath) {
  try {
    return JSON.parse(readFileSync(specPath, "utf8"));
  } catch {
    return undefined;
  }
}

function writeRecord(path, record) {
  try {
    writeFileSync(path, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}
const HEARTBEAT_INTERVAL_MS = 1000;
const KEEP_ALIVE_MS = 60 * 1000;

/** Sends at most one progress message per interval, so a busy job cannot flood the channel. */
export function throttledHeartbeat(send, now = () => performance.now()) {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    const current = now();
    if (current - last < HEARTBEAT_INTERVAL_MS) return;
    last = current;
    send({ type: "progress" });
  };
}

/**
 * The whole life of a job process: shuts the network, reads the spec, loads the product and runs the
 * job. `load` is replaced only by the lab's tests, which run this same entry with a small product.
 */
export async function runJobProcess(specPath, load = loadProduct) {
  const send = (message) => process.send?.(message);
  refuseNetwork();
  const spec = readSpec(specPath);
  if (spec === undefined) return await exitLabIo();
  // Keeps the process alive while the product works: an iterator that waits on a promise nothing
  // will settle then falls silent and ends as a hang, as the server would stall, instead of Node
  // exiting at once. The exits below end it.
  setInterval(() => undefined, KEEP_ALIVE_MS);
  let result;
  try {
    const product = await load();
    // `indexing` reaches the parent right before each `runIndexingJob`: an exit or silence before
    // the first one is the lab's own setup failing, never the product's.
    const options = {
      product,
      heartbeat: throttledHeartbeat(send),
      onIndexing: () => announce("indexing"),
    };
    result = await runJobSpec(spec, options);
  } catch (error) {
    if (!writeRecord(spec.resultPath, { benchError: errorName(error) })) {
      return await exitLabIo();
    }
    process.exit(BENCH_ERROR_EXIT);
  }
  if (!writeRecord(spec.resultPath, result)) return await exitLabIo();
  // `done` says the result is written; the exit waits until the message is on the channel.
  await announce("done");
  process.exit(0);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runJobProcess(process.argv[2]);
}
