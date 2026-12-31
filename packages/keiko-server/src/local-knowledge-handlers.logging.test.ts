import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
// The field incident this whole log exists for: a Knowledge Pod indexing run sits at
// "0 of 1 documents, 0 of 36 vectors" for six minutes and is then cancelled. No error, no
// evidence. The instrumentation that would have explained it lives in `keiko-local-knowledge`
// (which embedding transport was chosen, every retry) and in `keiko-model-gateway` (the dispatch
// attempt, the failure kind, the HTTP status) — and both are reached ONLY through an optional
// sink the BFF has to supply. Unsupplied, every one of those lines resolves to a no-op and the
// six minutes stay blank no matter how the operator configures logging.
//
// These tests therefore never assert that an argument was passed. Each drives the real handler or
// the real exported adapter composer and asserts on a line emitted by the package UNDER the
// wiring, so removing the wiring makes them fail.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import { DEFAULT_ATLASSIAN_SYNC_BOUNDS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { activityLogEventRegistration } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  addSourceToCapsule,
  applyConnectorSyncRun,
  createDefaultParserRegistry,
  getCapsule,
  holdPodForIndexing,
  listCapsuleSources,
  openKnowledgeStore,
  persistConnectorSourceMetadata,
  refreshRepositoryPod,
  resolveKnowledgeStorePath,
  startEmbeddingMigration,
  updateSourceScopeInCapsule,
  type OcrPageResult,
} from "@oscharko-dev/keiko-local-knowledge";
import type {
  GatewayConfig,
  ModelProviderConfig,
  OpenAIEmbeddingOutcome,
} from "@oscharko-dev/keiko-model-gateway";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import {
  awaitDetachedCapsuleIndexing,
  handleCancelLocalKnowledgeCapsuleIndexing,
  handleConnectLocalKnowledgeCapsule,
  handleCreateLocalKnowledgeCapsule,
  handleGetLocalKnowledgeCapsule,
  handleUpdateLocalKnowledgeCapsule,
  handleRebindLocalKnowledgeCapsuleSource,
  handleReindexLocalKnowledgeCapsule,
  handleStartLocalKnowledgeCapsuleIndexing,
  localKnowledgeEmbeddingAdapterForProvider,
} from "./local-knowledge-handlers.js";
import { localKnowledgeIndexingRegistry } from "./local-knowledge-indexing-registry.js";
import { createServerLogger, setServerLogger, type ServerLogEvent } from "./observability/index.js";
import { createRunRegistry } from "./runs.js";
import type { RouteContext, RouteResult } from "./routes.js";
import { createInMemoryUiStore } from "./store/index.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const EMBEDDING_MODEL = "text-embedding-3-small";
const EMBEDDING_DIMENSIONS = 1536;
const ENDPOINT = "https://gateway.example.test/v1";
const MOVED_MODEL = "text-embedding-3-large";

const tempDirs: string[] = [];

afterEach(() => {
  localKnowledgeIndexingRegistry.reset();
  resetServerLogger();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() ?? "", { recursive: true, force: true });
  }
});

function gatewayConfig(): GatewayConfig {
  return {
    providers: [
      {
        modelId: EMBEDDING_MODEL,
        baseUrl: ENDPOINT,
        apiKey: "redacted",
        timeoutMs: 30_000,
        maxRetries: 1,
        retryBaseDelayMs: 100,
      },
    ],
    circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
  };
}

function embeddingProvider(): ModelProviderConfig {
  const provider = gatewayConfig().providers[0];
  if (provider === undefined) throw new Error("missing embedding provider");
  return provider;
}

// The production deps, minus the embedding seam. Tests that want a deterministic in-process
// embedding add `localKnowledgeEmbeddingRequest`; the adapter test deliberately leaves it off so
// the REAL `requestOpenAIEmbedding` transport runs.
function depsFor(tmp: string): UiHandlerDeps {
  return {
    config: gatewayConfig(),
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    uiDbPath: join(tmp, "keiko-ui.db"),
  };
}

function scalarEmbeddingDeps(tmp: string): UiHandlerDeps {
  return {
    ...depsFor(tmp),
    localKnowledgeEmbeddingRequest: vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        value: {
          vector: Float32Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => i / 1000),
          modelId: EMBEDDING_MODEL,
        },
      }),
    ),
  };
}

function jsonRequest(body: Record<string, unknown>, method: string): IncomingMessage {
  const req = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]) as IncomingMessage;
  req.method = method;
  req.headers = { "content-type": "application/json", "x-keiko-csrf": "1" };
  return req;
}

function ctx(method: string, body: Record<string, unknown> = {}): RouteContext {
  return {
    correlationId: undefined,
    req: jsonRequest(body, method),
    res: {} as never,
    params: {},
    url: new URL("http://127.0.0.1/api/local-knowledge/capsules"),
  };
}

function capture(): BufferedServerLogSink {
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
  return sink;
}

function tempWorkspace(): string {
  const tmp = mkdtempSync(join(tmpdir(), "keiko-lk-log-"));
  tempDirs.push(tmp);
  return tmp;
}

async function createCapsule(deps: UiHandlerDeps): Promise<KnowledgeCapsuleId> {
  const created = await handleCreateLocalKnowledgeCapsule(
    ctx("POST", { displayName: "Logged Pod" }),
    deps,
  );
  return (created.body as { readonly capsule: { readonly id: KnowledgeCapsuleId } }).capsule.id;
}

async function createIndexableCapsule(
  deps: UiHandlerDeps,
  tmp: string,
): Promise<KnowledgeCapsuleId> {
  const docsRoot = join(tmp, "docs");
  mkdirSync(docsRoot, { recursive: true });
  writeFileSync(join(docsRoot, "note.md"), "# Note\n\nOne indexed document.\n", "utf8");
  const capsuleId = await createCapsule(deps);
  const store = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
  });
  addSourceToCapsule(store, capsuleId, {
    id: "src-logged" as KnowledgeSourceId,
    displayName: "Docs",
    tags: [],
    scope: { kind: "folder", rootPath: docsRoot, recursive: true },
  });
  store.close();
  return capsuleId;
}

async function syncConnectorFixture(
  deps: UiHandlerDeps,
  tmp: string,
  capsuleId: KnowledgeCapsuleId,
): Promise<void> {
  const store = openKnowledgeStore({ dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }) });
  const sourceId = "src-connector-fixture" as KnowledgeSourceId;
  const provider = deps.config?.providers[0];
  if (provider === undefined) throw new Error("Missing fixture provider");
  try {
    persistConnectorSourceMetadata(store, capsuleId, sourceId, {
      provider: "confluence",
      connectorId: "cred-fixture",
      baseUrl: "https://fixture.atlassian.net",
      scopeKeys: ["ENG"],
      bounds: DEFAULT_ATLASSIAN_SYNC_BOUNDS,
    });
    const itemKey = "confluence:cred-fixture:101";
    const text =
      "<html><body><h1>Fixture wiki page</h1><p>The retention period is twenty years.</p></body></html>";
    const applied = await applyConnectorSyncRun(
      {
        store,
        capsuleId,
        sourceId,
        parserRegistry: createDefaultParserRegistry(),
        embeddingAdapter: localKnowledgeEmbeddingAdapterForProvider(deps, provider),
      },
      {
        items: [
          {
            itemKey,
            relativePath: "pages/101.html",
            title: "Fixture wiki page",
            bytes: new TextEncoder().encode(text),
          },
        ],
        enumeratedItemKeys: [itemKey],
        deniedItemKeys: [],
        failedItemKeys: [],
      },
    );
    expect(applied.indexing).toMatchObject({ status: "succeeded", processedDocuments: 1 });
  } finally {
    store.close();
  }
}

function representMissingMountItemsAsAnEmptyFolder(
  tmp: string,
  capsuleId: KnowledgeCapsuleId,
): void {
  const rootPath = join(tmp, "empty-mount");
  mkdirSync(rootPath);
  const store = openKnowledgeStore({ dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }) });
  try {
    const source = listCapsuleSources(store, capsuleId)[0];
    if (source?.scope.kind !== "files") throw new Error("Missing mounted source");
    updateSourceScopeInCapsule(store, capsuleId, source.id, { ...source.scope, rootPath });
  } finally {
    store.close();
  }
}

async function startIndexing(
  deps: UiHandlerDeps,
  capsuleId: string,
  correlationId?: string,
): Promise<RouteResult> {
  return handleStartLocalKnowledgeCapsuleIndexing(
    { ...ctx("POST"), correlationId, params: { capsuleId } },
    deps,
  );
}

async function refreshIndex(
  deps: UiHandlerDeps,
  capsuleId: string,
  body: Record<string, unknown> = {},
): Promise<RouteResult> {
  return handleReindexLocalKnowledgeCapsule(
    {
      ...ctx("POST", { mode: "changed-files", ...body }),
      correlationId: "corr-refresh",
      params: { capsuleId },
    },
    deps,
  );
}

async function cancelIndexing(deps: UiHandlerDeps, capsuleId: string): Promise<RouteResult> {
  return handleCancelLocalKnowledgeCapsuleIndexing({ ...ctx("POST"), params: { capsuleId } }, deps);
}

function jobIdOf(accepted: RouteResult): string {
  const jobId = (accepted.body as { readonly jobId?: string }).jobId;
  if (jobId === undefined) throw new TypeError("the 202 body did not name a job id");
  return jobId;
}

// The op names the route writes. Named once so a rename cannot leave half the assertions passing
// against a line that no longer exists.
const START_ACCEPTED = "indexing.start.accepted";
const START_REFUSED = "indexing.start.refused";
const RUN_LAUNCHED = "indexing.detached-run.launched";
const CANCEL_REQUESTED = "indexing.cancel.requested";
const CANCEL_REFUSED = "indexing.cancel.refused";
const CANCEL_ACCEPTED = "indexing.cancel.accepted";
const SOURCE_CONFIRMATION = "local-knowledge.source.confirmation-required";
const SOURCE_CONNECT = "local-knowledge.source.connect";
const ROUTE_OPERATIONS: ReadonlySet<string> = new Set([
  START_ACCEPTED,
  START_REFUSED,
  RUN_LAUNCHED,
  "indexing.detached-run.failed",
  CANCEL_REQUESTED,
  CANCEL_REFUSED,
  CANCEL_ACCEPTED,
  SOURCE_CONFIRMATION,
  SOURCE_CONNECT,
]);

function lineFor(sink: BufferedServerLogSink, op: string): ServerLogEvent {
  const event = sink.events.find((candidate) => candidate.op === op);
  if (event === undefined) {
    throw new TypeError(`no activity-log line was written for ${op}`);
  }
  if (ROUTE_OPERATIONS.has(op)) {
    expect(
      activityLogEventRegistration(event as unknown as Readonly<Record<PropertyKey, unknown>>),
    ).toBeDefined();
    expect(event.extra).toMatchObject({ completeness: "complete", loss: "none" });
  }
  return event;
}

async function indexOneDocument(deps: UiHandlerDeps, tmp: string): Promise<void> {
  const capsuleId = await createIndexableCapsule(deps, tmp);
  const accepted = await startIndexing(deps, String(capsuleId));
  expect(accepted.status).toBe(202);
  await awaitDetachedCapsuleIndexing(String(capsuleId));
}

// ─── Deterministic in-flight runs ─────────────────────────────────────────────
//
// Three of the refusal paths and the interesting cancellation only exist WHILE a run is in
// flight, so the tests below have to hold one there. They do it with a gate rather than a delay:
// `hold()` announces that the run reached the seam and then blocks on a promise the test resolves.
// Awaiting `reached` is a condition, not a duration — nothing here depends on how fast anything
// runs, and no line is asserted while the run could still be somewhere else.

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  if (resolve === undefined) {
    throw new TypeError("the promise executor did not run synchronously");
  }
  return { promise, resolve };
}

interface Gate<T> {
  // Resolves once the run has entered the gated seam.
  readonly reached: Promise<void>;
  readonly release: (value: T) => void;
  readonly hold: () => Promise<T>;
}

function createGate<T>(): Gate<T> {
  const arrival = deferred<undefined>();
  const held = deferred<T>();
  return {
    reached: arrival.promise,
    release: held.resolve,
    hold: (): Promise<T> => {
      arrival.resolve(undefined);
      return held.promise;
    },
  };
}

const SCALAR_EMBEDDING: OpenAIEmbeddingOutcome = {
  ok: true,
  value: {
    vector: Float32Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => i / 1000),
    modelId: EMBEDDING_MODEL,
  },
};

// Blocks the run at the first embedding call — AFTER the orchestrator has persisted the running
// job row, which is what makes the second POST land on `job-already-running`. This is also the
// exact state of the field incident: documents discovered, vectors at zero, nothing moving.
function embeddingGatedDeps(tmp: string, gate: Gate<OpenAIEmbeddingOutcome>): UiHandlerDeps {
  return { ...depsFor(tmp), localKnowledgeEmbeddingRequest: () => gate.hold() };
}

// Blocks the run at the OCR capability probe, which `dispatchCapsuleIndexingJob` awaits BEFORE
// the orchestrator starts the job — so the launch map holds the capsule while no job row exists
// yet, which is the only state that reaches `run-already-starting`.
function ocrGatedDeps(tmp: string, gate: Gate<OcrPageResult>): UiHandlerDeps {
  return {
    ...scalarEmbeddingDeps(tmp),
    localKnowledgeOcrAdapter: { kind: "ocr", ocrPage: () => gate.hold() },
  };
}

describe("indexing options carry the process activity log", () => {
  it("puts the orchestrator's embedding-transport choice on the record", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const sink = capture();

    await indexOneDocument(deps, tmp);

    // Asserted as "the batcher wrote SOMETHING about this flush", not as one op name: the ops
    // this lane emits are owned by `keiko-local-knowledge` and will keep growing. What must never
    // regress is that the flush produces a record at all — with `logSink` dropped from the
    // options the batcher is mute and the whole embedding lane of a stuck run is unrecoverable.
    const batchLines = sink.events.filter(
      (event) => event.category === "embedding" && event.op.startsWith("embedding.batch."),
    );
    expect(batchLines.length).toBeGreaterThan(0);
  });

  it("names where a run that failed was thrown, without what it said", async () => {
    const tmp = tempWorkspace();
    const secret = "/Users/someone/private/customer.txt";
    const deps: UiHandlerDeps = {
      ...depsFor(tmp),
      localKnowledgeEmbeddingRequest: () =>
        Promise.reject(new TypeError(secret, { cause: new RangeError(secret) })),
    };
    const sink = capture();

    await indexOneDocument(deps, tmp);

    const finished = lineFor(sink, "indexing.job.finished");
    expect(finished.extra).toMatchObject({
      jobStatus: "failed",
      frames: expect.arrayContaining([
        expect.stringMatching(/^packages\/keiko-[a-z-]+\/(?:src|dist)\//u),
      ]) as unknown,
      causeChain: ["RangeError"],
    });
    expect(sink.lines().join("")).not.toContain(secret);
  });
});

describe("the composed embedding adapter carries the process activity log", () => {
  it("records the dispatch attempt and the failure of a real gateway embedding call", async () => {
    const tmp = tempWorkspace();
    // No `localKnowledgeEmbeddingRequest`: this exercises the real `requestOpenAIEmbedding`
    // ladder, with only the transport replaced, so every line asserted below is written by
    // `keiko-model-gateway` itself.
    const adapter = localKnowledgeEmbeddingAdapterForProvider(depsFor(tmp), embeddingProvider());
    const sink = capture();

    const outcome = await adapter.request({
      endpoint: ENDPOINT,
      apiKey: "redacted",
      modelId: EMBEDDING_MODEL,
      input: "one chunk",
      fetchImpl: () =>
        Promise.resolve(
          new Response("{}", { status: 500, headers: { "content-type": "application/json" } }),
        ),
    });

    expect(outcome.ok).toBe(false);
    // Two packages' worth of lines reached the sink through ONE wired field: the embedding
    // adapter's own outcome line and, underneath it, the HTTP transport line — an operator
    // reading `server.log` sees the answered 500, not a run that merely stopped.
    expect(sink.events.map((event) => event.category)).toContain("http");
    expect(
      sink.events.find((event) => event.category === "embedding" && event.status === 500),
    ).toMatchObject({ level: "warn", errorKind: "unavailable" });
  });

  it("keeps only the endpoint digest on the line and the api key off it", async () => {
    const tmp = tempWorkspace();
    const adapter = localKnowledgeEmbeddingAdapterForProvider(depsFor(tmp), embeddingProvider());
    const sink = capture();

    await adapter.request({
      endpoint: ENDPOINT,
      apiKey: ["sk", "secret", "value"].join("-"),
      modelId: EMBEDDING_MODEL,
      input: "one chunk",
      fetchImpl: () => Promise.resolve(new Response("{}", { status: 500 })),
    });

    const serialised = sink.lines().join("");
    expect(
      sink.events.some((event) => /^[a-f0-9]{64}$/u.test(String(event.extra?.endpointDigest))),
    ).toBe(true);
    expect(serialised).not.toContain("https://gateway.example.test");
    expect(serialised).not.toContain(["sk", "secret", "value"].join("-"));
    expect(serialised).not.toContain("one chunk");
  });
});

// The distinction the field incident could not make. A Knowledge Pod run that shows no progress
// has three possible explanations, and until the start route wrote anything at all they looked
// identical in `server.log`: the POST was REFUSED (and which of five ways), the run was ACCEPTED
// and launched, or it was launched and then hung. Every test below drives the real handler and
// asserts on the line it emitted, so deleting the line fails the test.
describe("the start-indexing route is on the record", () => {
  it("names the minted job id and joins the 202 to the orchestrator's own lines", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createIndexableCapsule(deps, tmp);
    const sink = capture();

    const accepted = await startIndexing(deps, String(capsuleId), "request-indexing-launch-parent");
    expect(accepted.status).toBe(202);
    await awaitDetachedCapsuleIndexing(String(capsuleId));

    const jobId = jobIdOf(accepted);
    expect(lineFor(sink, START_ACCEPTED)).toMatchObject({
      level: "info",
      category: "indexing",
      status: 202,
      correlationId: jobId,
      extra: { jobIdMinted: true, sourceCount: 1 },
    });
    // Activity Log proof (#3532): the captured event, formatted exactly as the production file
    // sink persists it, resolves indexing.start.accepted for the op-catalog.
    const startedProof = expectActivityLogProof(
      "indexing.start.accepted.line",
      formatActivityLogProofLine(lineFor(sink, START_ACCEPTED)),
    );
    expect(startedProof).toMatchObject({
      correlationId: jobId,
      jobIdMinted: true,
      sourceCount: 1,
    });
    // The join, asserted against the PRODUCER rather than a restated formula: the capsule digest
    // on the route's line has to be the digest `keiko-local-knowledge` puts on the run's own
    // lines, or an operator holding the 202's job id still cannot reach the six blank minutes.
    const jobStarted = lineFor(sink, "indexing.job.started");
    expect(jobStarted.correlationId).toBe(jobId);
    expect(lineFor(sink, START_ACCEPTED).extra?.capsuleIdDigest).toBe(
      jobStarted.extra?.capsuleIdDigest,
    );
  });

  it("records the launch of the detached run under the same correlation id", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createIndexableCapsule(deps, tmp);
    const sink = capture();

    const accepted = await startIndexing(deps, String(capsuleId), "request-indexing-launch-parent");
    await awaitDetachedCapsuleIndexing(String(capsuleId));

    // Everything between the 202 and the orchestrator's first line — the detached store open and
    // its migrations — is only witnessed by this line. Without it a hang there is invisible.
    expect(lineFor(sink, RUN_LAUNCHED)).toMatchObject({
      level: "info",
      category: "indexing",
      correlationId: jobIdOf(accepted),
      parentCorrelationId: "request-indexing-launch-parent",
      extra: { jobIdMinted: true },
    });
    const ops = sink.events.map((event) => event.op);
    expect(ops.indexOf(RUN_LAUNCHED)).toBeGreaterThan(ops.indexOf(START_ACCEPTED));
    // Activity Log proof (#3532): this is the one parent-correlation-bearing line among the
    // seven — it carries the REQUEST's correlation id as `parentCorrelationId` alongside its own
    // (minted) `correlationId`, so the two runs join without collapsing into one id.
    const launchedProof = expectActivityLogProof(
      "indexing.detached-run.launched.line",
      formatActivityLogProofLine(lineFor(sink, RUN_LAUNCHED)),
    );
    expect(launchedProof).toMatchObject({
      correlationId: jobIdOf(accepted),
      parentCorrelationId: "request-indexing-launch-parent",
      jobIdMinted: true,
    });
  });

  it("keeps the raw capsule id off the route's own lines", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createIndexableCapsule(deps, tmp);
    const sink = capture();

    await startIndexing(deps, String(capsuleId));
    await awaitDetachedCapsuleIndexing(String(capsuleId));

    const routeLines = sink.events.filter((event) => event.op.startsWith("indexing.start."));
    expect(routeLines.length).toBeGreaterThan(0);
    for (const line of routeLines) {
      expect(line.extra?.capsuleIdDigest).not.toBe(String(capsuleId));
      expect(line.extra?.capsuleIdDigest).toMatch(/^[0-9a-f]{16}$/u);
    }
  });
});

// Several refusals share one status. A status number cannot tell them apart, so each one has to name
// itself — that is the whole of item 2.
describe("every refusal of a start names which refusal it was", () => {
  it("records an unknown capsule as capsule-not-found", async () => {
    const deps = scalarEmbeddingDeps(tempWorkspace());
    const sink = capture();

    const result = await startIndexing(deps, "no-such-capsule", "corr-refused");

    expect(result.status).toBe(404);
    expect(lineFor(sink, START_REFUSED)).toMatchObject({
      correlationId: "corr-refused",
      level: "warn",
      category: "indexing",
      status: 404,
      errorKind: "invalid-request",
      extra: { reason: "capsule-not-found" },
    });
    // Activity Log proof (#3532): the captured event, formatted exactly as the production file
    // sink persists it, resolves indexing.start.refused for the op-catalog.
    const refusedProof = expectActivityLogProof(
      "indexing.start.refused.line",
      formatActivityLogProofLine(lineFor(sink, START_REFUSED)),
    );
    expect(refusedProof).toMatchObject({ reason: "capsule-not-found" });
  });

  it("records a capsule with no sources as capsule-has-no-sources", async () => {
    const deps = scalarEmbeddingDeps(tempWorkspace());
    const capsuleId = await createCapsule(deps);
    const sink = capture();

    const result = await startIndexing(deps, String(capsuleId));

    expect(result.status).toBe(409);
    expect(lineFor(sink, START_REFUSED)).toMatchObject({
      status: 409,
      errorKind: "invalid-request",
      extra: { reason: "capsule-has-no-sources" },
    });
  });

  it("records a withdrawn embedding model as no-embedding-capable-model", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createIndexableCapsule(deps, tmp);
    const sink = capture();

    // The capsule was created against a configured embedding model; the gateway configuration no
    // longer offers one. This is the refusal an operator most often mistakes for a stuck run.
    const withdrawn: UiHandlerDeps = {
      ...deps,
      config: { ...gatewayConfig(), providers: [] },
    };
    const result = await startIndexing(withdrawn, String(capsuleId));

    expect(result.status).toBe(409);
    expect(lineFor(sink, START_REFUSED)).toMatchObject({
      status: 409,
      errorKind: "unavailable",
      extra: { reason: "no-embedding-capable-model" },
    });
  });

  // An open change of the search model is one thing, a model that does not answer another: neither
  // is a missing model, and the reindex route says no as audibly as the start route.
  it.each([
    ["Process now", startIndexing],
    ["Refresh", refreshIndex],
  ] as const)("names why no model can process the pod on %s", async (_name, processPod) => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = String(await createIndexableCapsule(deps, tmp));
    const moved: UiHandlerDeps = {
      ...deps,
      config: {
        ...gatewayConfig(),
        providers: gatewayConfig().providers.map((entry) => ({ ...entry, modelId: MOVED_MODEL })),
      },
    };
    // The interface shows an open change as a wait, so its answer carries a code of its own.
    const refusal = async (processed: UiHandlerDeps, code: string): Promise<ServerLogEvent> => {
      const sink = capture();
      expect(await processPod(processed, capsuleId)).toMatchObject({
        status: 409,
        body: { error: { code } },
      });
      return lineFor(sink, START_REFUSED);
    };

    const unanswered = (): Promise<OpenAIEmbeddingOutcome> =>
      Promise.resolve({ ok: false as const, kind: "transport" as const });
    const silent = { ...moved, localKnowledgeEmbeddingRequest: unanswered };
    expect(await refusal(silent, "LOCAL_KNOWLEDGE_CONFLICT")).toMatchObject({
      errorKind: "unavailable",
      extra: { reason: "embedding-preflight-failed" },
    });

    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const identity = getCapsule(store, capsuleId as KnowledgeCapsuleId)?.embeddingModelIdentity;
    if (identity === undefined) throw new TypeError("expected the pod");
    startEmbeddingMigration(store, { ...identity, modelId: MOVED_MODEL }, [
      { capsuleId: capsuleId as KnowledgeCapsuleId, choice: "reindex" },
    ]);
    store.close();
    const answers: UiHandlerDeps = {
      ...moved,
      localKnowledgeEmbeddingRequest: (request) =>
        Promise.resolve({
          ok: true as const,
          value: {
            vector: Float32Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) => i / 1000),
            modelId: request.modelId,
          },
        }),
    };
    expect(await refusal(answers, "search-model-change-open")).toMatchObject({
      errorKind: "conflict",
      extra: { reason: "search-model-change-open" },
    });
  });

  it("declines contextual retrieval changes on a sync-only pod before saving any field", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);
    await syncConnectorFixture(deps, tmp, capsuleId);
    const params = { capsuleId };
    const patch = { displayName: "Unapplied", contextualRetrieval: { enabled: true } };
    const result = await handleUpdateLocalKnowledgeCapsule(
      { ...ctx("PATCH", patch), params },
      deps,
    );
    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "connector-sync-required" } },
    });
    const detail = await handleGetLocalKnowledgeCapsule({ ...ctx("GET"), params }, deps);
    expect(detail.body).toMatchObject({ connectorOnly: true });
    expect(detail.body).not.toHaveProperty("health.contextualRetrieval");
    expect(detail.body).not.toHaveProperty("capsule.contextualRetrieval");
    expect(detail.body).toHaveProperty("capsule.displayName", "Logged Pod");
    const renamed = await handleUpdateLocalKnowledgeCapsule(
      { ...ctx("PATCH", { displayName: "Team wiki" }), params },
      deps,
    );
    expect(renamed).toMatchObject({ status: 200, body: { capsule: { displayName: "Team wiki" } } });
  });

  it("names a start refused because a source moved into a denied location (FU-1223-04.19)", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);
    const denied = join(tmp, ".aws");
    mkdirSync(denied, { recursive: true });
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    addSourceToCapsule(store, capsuleId as KnowledgeCapsuleId, {
      id: "src-denied" as KnowledgeSourceId,
      displayName: "denied",
      tags: [],
      scope: { kind: "folder", rootPath: denied, recursive: true },
    });
    store.close();
    const sink = capture();

    const result = await handleStartLocalKnowledgeCapsuleIndexing(
      { ...ctx("POST"), params: { capsuleId } },
      deps,
    );

    expect(result.status).toBe(400);
    expect(
      expectActivityLogProof(
        "indexing.start.refused.line",
        formatActivityLogProofLine(lineFor(sink, START_REFUSED)),
      ),
    ).toMatchObject({ reason: "source-location-denied", errorKind: "authority-denied" });
  });

  it.each([
    ["full-rebuild", false],
    ["full-rebuild", true],
    ["full-reembed", true],
  ] as const)(
    "directs connector-only %s to Sync when a host folder exists: %s",
    async (mode, hostFolderExists) => {
      const tmp = tempWorkspace();
      const deps = scalarEmbeddingDeps(tmp);
      const capsuleId = await createCapsule(deps);
      await syncConnectorFixture(deps, tmp, capsuleId);
      if (hostFolderExists) representMissingMountItemsAsAnEmptyFolder(tmp, capsuleId);
      const provider = deps.localKnowledgeEmbeddingRequest;
      if (provider === undefined) throw new Error("Missing fixture provider");
      vi.mocked(provider).mockClear();
      const sink = capture();

      const result = await refreshIndex(deps, capsuleId, { mode });

      expect(result).toMatchObject({
        status: 409,
        body: {
          error: { code: "connector-sync-required" },
        },
      });
      expect(result.body).toHaveProperty("error.message", expect.stringContaining("Sync"));
      expect(deps.localKnowledgeEmbeddingRequest).not.toHaveBeenCalled();
      expect(sink.events.some((event) => event.op === "indexing.job.received")).toBe(false);
      const refusal = lineFor(sink, START_REFUSED);
      expect(refusal.correlationId).toBe("corr-refresh");
      expect(refusal.errorKind).toBe("conflict");
      expect(
        expectActivityLogProof("indexing.start.refused.line", formatActivityLogProofLine(refusal)),
      ).toMatchObject({ reason: "connector-sync-required" });
      const store = openKnowledgeStore({
        dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
      });
      try {
        expect(
          store._internal.db
            .prepare("SELECT COUNT(*) AS n FROM documents WHERE capsule_id = ?")
            .get(capsuleId),
        ).toEqual({ n: 1 });
      } finally {
        store.close();
      }
    },
  );

  it("retains the connector rebuild fence when its approved scope cannot be decoded", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);
    await syncConnectorFixture(deps, tmp, capsuleId);
    representMissingMountItemsAsAnEmptyFolder(tmp, capsuleId);
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    try {
      store._internal.db
        .prepare("UPDATE connector_sources SET scope_keys_json = '{}' WHERE capsule_id = ?")
        .run(capsuleId);
      const result = await refreshIndex(deps, capsuleId, { mode: "full-rebuild" });

      const documents = store._internal.db
        .prepare("SELECT COUNT(*) AS n FROM documents WHERE capsule_id = ?")
        .get(capsuleId);
      expect({ result, documents }).toMatchObject({
        result: { status: 409, body: { error: { code: "connector-sync-required" } } },
        documents: { n: 1 },
      });
    } finally {
      store.close();
    }
  });

  it("records why a refresh was refused before any model was asked", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const refusal = async (
      capsuleId: string,
      body: Record<string, unknown> = {},
    ): Promise<ServerLogEvent> => {
      const sink = capture();
      await refreshIndex(deps, capsuleId, body);
      return lineFor(sink, START_REFUSED);
    };
    expect((await refusal("cap-missing")).extra).toMatchObject({ reason: "capsule-not-found" });
    const empty = String(await createCapsule(deps));
    expect((await refusal(empty)).extra).toMatchObject({ reason: "capsule-has-no-sources" });
    const pod = String(await createIndexableCapsule(deps, tmp));
    expect(await refusal(pod, { mode: "resume", resumeJobId: "job-gone" })).toMatchObject({
      correlationId: "corr-refresh",
      errorKind: "conflict",
      extra: { reason: "resume-job-unavailable" },
    });
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES ('job-running-elsewhere', :c, '[]', 10, NULL, 'running', 1, 0, 0, 0, NULL, NULL, NULL, 0)",
      )
      .run({ c: pod });
    store.close();
    localKnowledgeIndexingRegistry.start(pod);
    localKnowledgeIndexingRegistry.attachJobId(pod, "job-running-elsewhere");
    expect(await refusal(pod)).toMatchObject({
      correlationId: "job-running-elsewhere",
      errorKind: "conflict",
      extra: { reason: "job-already-running" },
    });
  });

  it("records a second start against a running job as job-already-running", async () => {
    const tmp = tempWorkspace();
    const gate = createGate<OpenAIEmbeddingOutcome>();
    const deps = embeddingGatedDeps(tmp, gate);
    const capsuleId = await createIndexableCapsule(deps, tmp);
    const sink = capture();

    const first = await startIndexing(deps, String(capsuleId));
    await gate.reached;
    const second = await startIndexing(deps, String(capsuleId));
    gate.release(SCALAR_EMBEDDING);
    await awaitDetachedCapsuleIndexing(String(capsuleId));

    expect(second.status).toBe(409);
    // Correlated to the job that is BLOCKING the request, which is the operator's next question.
    expect(lineFor(sink, START_REFUSED)).toMatchObject({
      level: "warn",
      status: 409,
      correlationId: jobIdOf(first),
      errorKind: "conflict",
      extra: { reason: "job-already-running" },
    });
  });

  it("records a second start before the job row exists as run-already-starting", async () => {
    const tmp = tempWorkspace();
    const gate = createGate<OcrPageResult>();
    // The capsule is created through UN-gated deps on purpose: capsule creation probes the same
    // OCR adapter, and gating that probe would hold the setup for the probe's own 5s deadline —
    // a real wall-clock wait, in a test whose determinism has to come from the gate alone.
    const capsuleId = await createIndexableCapsule(scalarEmbeddingDeps(tmp), tmp);
    const deps = ocrGatedDeps(tmp, gate);
    const sink = capture();

    await startIndexing(deps, String(capsuleId));
    await gate.reached;
    const second = await startIndexing(deps, String(capsuleId));
    gate.release({ ok: false, reason: "ocr-not-configured" });
    await awaitDetachedCapsuleIndexing(String(capsuleId));

    expect(second.status).toBe(409);
    // The narrow window the launch map exists to close: no persisted job row yet, so this is NOT
    // `job-already-running`, and the two must never be conflated on the record.
    expect(lineFor(sink, START_REFUSED)).toMatchObject({
      status: 409,
      errorKind: "conflict",
      extra: { reason: "run-already-starting" },
    });
  });
});

// FU-1223-04.5: every way into a run goes through one admission, so two runs of a pod never overlap
// and the accepted one keeps the controller that a cancellation aborts.
describe("one index run per pod", () => {
  const rebuildIndex = (deps: UiHandlerDeps, capsuleId: string): Promise<RouteResult> =>
    refreshIndex(deps, capsuleId, { mode: "full-rebuild", force: true });

  function receivedRuns(sink: BufferedServerLogSink): number {
    return sink.events.filter((event) => event.op === "indexing.job.received").length;
  }

  // Both requests have asked the registry: from here on only the gates decide what happens next.
  async function untilBothAsked(asked: { readonly mock: { calls: unknown[] } }): Promise<void> {
    await vi.waitFor(() => {
      expect(asked.mock.calls).toHaveLength(2);
    });
  }

  function insertInterruptedJob(tmp: string, capsuleId: string, jobId: string): void {
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES (:id, :c, '[\"src-logged\"]', 10, NULL, 'running', 1, 0, 0, 0, NULL, NULL, 'doc-1#u0#c0', 0)",
      )
      .run({ id: jobId, c: capsuleId });
    store.close();
  }

  it.each([
    ["a refresh after a start", startIndexing, refreshIndex],
    ["a refresh after a refresh", refreshIndex, refreshIndex],
    ["a start after a refresh", refreshIndex, startIndexing],
    ["a rebuild after a start", startIndexing, rebuildIndex],
  ] as const)("refuses %s that has no job row yet", async (_name, first, second) => {
    const tmp = tempWorkspace();
    const gate = createGate<OcrPageResult>();
    const capsuleId = String(await createIndexableCapsule(scalarEmbeddingDeps(tmp), tmp));
    const deps = ocrGatedDeps(tmp, gate);
    const sink = capture();
    const asked = vi.spyOn(localKnowledgeIndexingRegistry, "start");

    const running = first(deps, capsuleId);
    await gate.reached;
    const later = second(deps, capsuleId);
    await untilBothAsked(asked);
    gate.release({ ok: false, reason: "ocr-not-configured" });
    await running;
    const refused = await later;
    await awaitDetachedCapsuleIndexing(capsuleId);

    expect(refused.status).toBe(409);
    expect(lineFor(sink, START_REFUSED)).toMatchObject({
      status: 409,
      errorKind: "conflict",
      extra: { reason: "run-already-starting" },
    });
    expect(receivedRuns(sink)).toBe(1);
  });

  it("refuses a second rebuild while the first one still checks its model", async () => {
    const tmp = tempWorkspace();
    const gate = createGate<OpenAIEmbeddingOutcome>();
    const scalar = scalarEmbeddingDeps(tmp);
    const capsuleId = String(await createIndexableCapsule(scalar, tmp));
    const deps = embeddingGatedDeps(tmp, gate);
    const sink = capture();

    const first = rebuildIndex(deps, capsuleId);
    await gate.reached;
    expect(receivedRuns(sink)).toBe(0);
    const second = rebuildIndex(deps, capsuleId);
    await vi.waitFor(() => lineFor(sink, START_REFUSED));
    gate.release({ ok: false, kind: "transport" });

    expect((await second).status).toBe(409);
    // The model did not answer, so the first request ends without a run and gives the pod back.
    expect((await first).status).toBe(409);
    expect(
      sink.events
        .filter((event) => event.op === START_REFUSED)
        .map((event) => event.extra?.reason)
        .sort(),
    ).toEqual(["embedding-preflight-failed", "run-already-starting"]);
    expect((await refreshIndex(scalar, capsuleId)).status).toBe(200);
    expect(receivedRuns(sink)).toBe(1);
  });

  it("continues an interrupted job once when Continue arrives twice", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = String(await createIndexableCapsule(deps, tmp));
    insertInterruptedJob(tmp, capsuleId, "job-interrupted");
    const sink = capture();
    const resume = (): Promise<RouteResult> =>
      refreshIndex(deps, capsuleId, { mode: "resume", resumeJobId: "job-interrupted" });

    const answers = await Promise.all([resume(), resume()]);

    expect(answers.map((answer) => answer.status)).toEqual([200, 409]);
    expect(lineFor(sink, START_REFUSED).extra).toMatchObject({ reason: "resume-job-unavailable" });
    expect(receivedRuns(sink)).toBe(1);
  });

  it("aborts the run that is embedding although another request came after it", async () => {
    const tmp = tempWorkspace();
    const capsuleId = String(await createIndexableCapsule(scalarEmbeddingDeps(tmp), tmp));
    const ocr = createGate<OcrPageResult>();
    const embedding = createGate<OpenAIEmbeddingOutcome>();
    const signals: (AbortSignal | undefined)[] = [];
    const deps: UiHandlerDeps = {
      ...ocrGatedDeps(tmp, ocr),
      localKnowledgeEmbeddingRequest: (request) => {
        signals.push(request.signal);
        return embedding.hold();
      },
    };

    const asked = vi.spyOn(localKnowledgeIndexingRegistry, "start");

    await startIndexing(deps, capsuleId);
    await ocr.reached;
    const later = refreshIndex(deps, capsuleId);
    await untilBothAsked(asked);
    ocr.release({ ok: false, reason: "ocr-not-configured" });
    await embedding.reached;
    expect((await cancelIndexing(deps, capsuleId)).status).toBe(200);
    const aborted = signals.map((signal) => signal?.aborted);
    embedding.release(SCALAR_EMBEDDING);
    await later;
    await awaitDetachedCapsuleIndexing(capsuleId);

    expect(aborted).toEqual([true]);
  });

  it("names the job of a run that has closed its row but not ended", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = String(await createIndexableCapsule(deps, tmp));
    localKnowledgeIndexingRegistry.start(capsuleId);
    localKnowledgeIndexingRegistry.attachJobId(capsuleId, "job-ending");
    const sink = capture();

    const refused = await refreshIndex(deps, capsuleId);

    expect(refused).toMatchObject({
      status: 409,
      body: { error: { code: "indexing-already-running" }, jobId: "job-ending" },
    });
    expect(lineFor(sink, START_REFUSED)).toMatchObject({
      correlationId: "job-ending",
      extra: { reason: "job-already-running" },
    });
  });

  it("gives the pod back when a start is refused for its folder", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);
    const denied = join(tmp, ".ssh");
    mkdirSync(denied);
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    addSourceToCapsule(store, capsuleId, {
      id: "src-denied" as KnowledgeSourceId,
      displayName: "Denied",
      tags: [],
      scope: { kind: "folder", rootPath: denied, recursive: true },
    });
    store.close();

    expect((await startIndexing(deps, String(capsuleId))).status).toBe(400);
    expect(localKnowledgeIndexingRegistry.isActiveCapsule(String(capsuleId))).toBe(false);
  });
});

// The customer in the field incident cancelled after six minutes, and the log would not have shown
// it. `indexing.job.finished` with status cancelled is written by the run when it OBSERVES the
// flag — a run wedged before that observation never writes one, which is exactly the case under
// investigation. The request line is therefore written on arrival, not on the run's reaction.
describe("cancelling an indexing run is on the record", () => {
  it("records the request and the accepted cancellation against the running job", async () => {
    const tmp = tempWorkspace();
    const gate = createGate<OpenAIEmbeddingOutcome>();
    const deps = embeddingGatedDeps(tmp, gate);
    const capsuleId = await createIndexableCapsule(deps, tmp);
    const sink = capture();

    const started = await startIndexing(deps, String(capsuleId));
    await gate.reached;
    const cancelled = await cancelIndexing(deps, String(capsuleId));
    gate.release(SCALAR_EMBEDDING);
    await awaitDetachedCapsuleIndexing(String(capsuleId));

    expect(cancelled.status).toBe(200);
    expect(lineFor(sink, CANCEL_REQUESTED)).toMatchObject({
      level: "info",
      category: "indexing",
    });
    expect(lineFor(sink, CANCEL_ACCEPTED)).toMatchObject({
      level: "warn",
      status: 200,
      correlationId: jobIdOf(started),
      extra: { cancellationRequested: true },
    });
    // Activity Log proof (#3532): each captured event, formatted exactly as the production file
    // sink persists it, resolves its op-catalog proof id.
    const requestedProof = expectActivityLogProof(
      "indexing.cancel.requested.line",
      formatActivityLogProofLine(lineFor(sink, CANCEL_REQUESTED)),
    );
    expect(requestedProof.capsuleIdDigest).toMatch(/^[0-9a-f]{16}$/u);
    const acceptedProof = expectActivityLogProof(
      "indexing.cancel.accepted.line",
      formatActivityLogProofLine(lineFor(sink, CANCEL_ACCEPTED)),
    );
    expect(acceptedProof).toMatchObject({
      correlationId: jobIdOf(started),
      cancellationRequested: true,
    });
  });

  // The reindex request answers only when its run ends. This code is the only thing that tells the
  // interface "paused" from "failed", so the pod page shows every other answer as an error.
  it("ends the reindex request of a cancelled run with indexing-cancelled", async () => {
    const tmp = tempWorkspace();
    const gate = createGate<OpenAIEmbeddingOutcome>();
    const deps = embeddingGatedDeps(tmp, gate);
    const capsuleId = await createIndexableCapsule(deps, tmp);

    const refresh = refreshIndex(deps, String(capsuleId));
    await gate.reached;
    const cancelled = await cancelIndexing(deps, String(capsuleId));
    gate.release(SCALAR_EMBEDDING);
    const ended = await refresh;

    expect(cancelled.status).toBe(200);
    expect(ended).toMatchObject({ status: 409, body: { error: { code: "indexing-cancelled" } } });
  });

  it("records a cancellation request even when the capsule does not exist", async () => {
    const deps = scalarEmbeddingDeps(tempWorkspace());
    const sink = capture();

    const result = await cancelIndexing(deps, "no-such-capsule");

    expect(result.status).toBe(404);
    expect(lineFor(sink, CANCEL_REQUESTED)).toMatchObject({ level: "info" });
    expect(lineFor(sink, CANCEL_REFUSED)).toMatchObject({
      level: "warn",
      status: 404,
      errorKind: "invalid-request",
      extra: { reason: "capsule-not-found" },
    });
  });

  it("records a cancellation with nothing running as no-running-job", async () => {
    const deps = scalarEmbeddingDeps(tempWorkspace());
    const capsuleId = await createCapsule(deps);
    const sink = capture();

    const result = await cancelIndexing(deps, String(capsuleId));

    expect(result.status).toBe(409);
    expect(lineFor(sink, CANCEL_REFUSED)).toMatchObject({
      status: 409,
      errorKind: "conflict",
      extra: { reason: "no-running-job" },
    });
    // Activity Log proof (#3532): the captured event, formatted exactly as the production file
    // sink persists it, resolves indexing.cancel.refused for the op-catalog.
    const refusedProof = expectActivityLogProof(
      "indexing.cancel.refused.line",
      formatActivityLogProofLine(lineFor(sink, CANCEL_REFUSED)),
    );
    expect(refusedProof).toMatchObject({ reason: "no-running-job" });
  });
});

// A wrong click in a folder dialog must never pull a whole Desktop or home folder into a pod.
// Both entry paths (connect and rebind) pass the same gate: a broad folder answers with the file
// count instead of being added, and only a repeated request that confirms it adds the folder.
describe("a broad folder is added only after the person confirmed its file count", () => {
  function broadFolder(tmp: string): string {
    const root = join(tmp, "everything");
    mkdirSync(root, { recursive: true });
    for (let index = 0; index <= 500; index += 1) {
      writeFileSync(join(root, `note-${String(index)}.md`), "# Note\n", "utf8");
    }
    return root;
  }

  async function connect(
    deps: UiHandlerDeps,
    capsuleId: KnowledgeCapsuleId,
    rootPath: string,
    confirmBroadFolder?: boolean,
  ): Promise<RouteResult> {
    const body = {
      scope: { kind: "folder", rootPath, recursive: true },
      ...(confirmBroadFolder === undefined ? {} : { confirmBroadFolder }),
    };
    return handleConnectLocalKnowledgeCapsule(
      { ...ctx("POST", body), correlationId: "corr-broad", params: { capsuleId } },
      deps,
    );
  }

  it("answers a broad folder with its file count, adds nothing and records why", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);
    const sink = capture();

    const result = await connect(deps, capsuleId, broadFolder(tmp));

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      confirmationRequired: { reason: "file-count", fileCount: 500, capped: true },
    });
    const line = lineFor(sink, SOURCE_CONFIRMATION);
    expect(line).toMatchObject({
      correlationId: "corr-broad",
      extra: { route: "connect", reason: "file-count", fileCount: 500, capped: true },
    });
    expect(JSON.stringify(line)).not.toContain(String(capsuleId));
    expect(JSON.stringify(line)).not.toContain(tmp);
    const proof = expectActivityLogProof(
      "local-knowledge.source.confirmation-required.line",
      formatActivityLogProofLine(line),
    );
    expect(proof).toMatchObject({ route: "connect", reason: "file-count" });
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    try {
      expect(listCapsuleSources(store, capsuleId)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("adds the broad folder once the request confirms it", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);

    const sink = capture();

    const result = await connect(deps, capsuleId, broadFolder(tmp), true);

    expect(result.status, JSON.stringify(result.body)).toBe(201);
    expect(lineFor(sink, SOURCE_CONNECT)).toMatchObject({
      extra: { route: "connect", outcome: "connected", confirmed: true },
    });
    expect(result.body).toMatchObject({ sources: [{ scope: { kind: "folder" } }] });
  });

  // FU-1219-27.7: the question ran before the idempotency check, so connecting the same broad
  // folder a second time asked for a confirmation that changes nothing.
  it("answers a broad folder that is already connected without asking again", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);
    const root = broadFolder(tmp);
    await connect(deps, capsuleId, root, true);
    const sink = capture();

    const result = await connect(deps, capsuleId, root);

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({ sources: [{ scope: { kind: "folder" } }] });
    expect(result.body).toHaveProperty("sources.length", 1);
    expect(sink.events.some((event) => event.op === SOURCE_CONFIRMATION)).toBe(false);
    expect(lineFor(sink, SOURCE_CONNECT)).toMatchObject({
      extra: { outcome: "already-connected" },
    });
  });

  // The already-connected answer rests on the whole scope: anything wider still asks.
  it("asks again when the same folder comes with another scope", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);
    const root = broadFolder(tmp);
    await connect(deps, capsuleId, root, true);

    const result = await handleConnectLocalKnowledgeCapsule(
      {
        ...ctx("POST", { scope: { kind: "folder", rootPath: root, recursive: false } }),
        params: { capsuleId },
      },
      deps,
    );

    expect(result.body).toHaveProperty("confirmationRequired");
  });

  it("adds an ordinary folder without asking", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);
    const root = join(tmp, "contracts");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.md"), "# A\n", "utf8");
    const sink = capture();

    const result = await connect(deps, capsuleId, root);

    expect(result.status).toBe(201);
    expect(sink.events.some((event) => event.op === SOURCE_CONFIRMATION)).toBe(false);
    expect(lineFor(sink, SOURCE_CONNECT)).toMatchObject({ extra: { confirmed: false } });
  });

  it("asks the same question when a source is moved to a broad folder", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createIndexableCapsule(deps, tmp);
    const sink = capture();
    const rebind = (confirmBroadFolder: boolean): Promise<RouteResult> =>
      handleRebindLocalKnowledgeCapsuleSource(
        {
          ...ctx("POST", { rootPath: broadFolder(tmp), confirmBroadFolder }),
          params: { capsuleId, sourceId: "src-logged" },
        },
        deps,
      );

    const asked = await rebind(false);
    expect(asked.body).toEqual({
      confirmationRequired: { reason: "file-count", fileCount: 500, capped: true },
    });
    expect(lineFor(sink, SOURCE_CONFIRMATION)).toMatchObject({ extra: { route: "rebind" } });

    const moved = await rebind(true);
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    expect(JSON.stringify(moved.body)).toContain("everything");
    const added = sink.events.filter(
      (event) => event.op === SOURCE_CONNECT && event.extra?.outcome === "connected",
    );
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ extra: { route: "rebind", confirmed: true } });
  });

  it("saves a source with its current broad folder without asking again", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);
    const rootPath = broadFolder(tmp);
    await connect(deps, capsuleId, rootPath, true);
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const [source] = listCapsuleSources(store, capsuleId);
    store.close();
    const sink = capture();

    const result = await handleRebindLocalKnowledgeCapsuleSource(
      { ...ctx("POST", { rootPath }), params: { capsuleId, sourceId: String(source?.id) } },
      deps,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toHaveProperty("sources.length", 1);
    expect(sink.events.some((event) => event.op === SOURCE_CONFIRMATION)).toBe(false);
  });

  it("refuses a duplicate broad folder without first asking for it", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createIndexableCapsule(deps, tmp);
    const rootPath = broadFolder(tmp);
    await connect(deps, capsuleId, rootPath, true);

    const result = await handleRebindLocalKnowledgeCapsuleSource(
      { ...ctx("POST", { rootPath }), params: { capsuleId, sourceId: "src-logged" } },
      deps,
    );

    expect(result.status, JSON.stringify(result.body)).toBe(409);
  });
});

// FU-1219-44.1: a connect left no line of its own, so a refused one was only a 400 in the request log.
describe("every connect and reconnect of a source writes one line with its outcome", () => {
  interface Pod {
    readonly tmp: string;
    readonly docs: string;
    readonly deps: UiHandlerDeps;
    readonly capsuleId: KnowledgeCapsuleId;
  }

  // The pod already holds the folder "docs" as "src-logged".
  async function pod(deps?: (tmp: string) => UiHandlerDeps): Promise<Pod> {
    const tmp = tempWorkspace();
    const podDeps = (deps ?? scalarEmbeddingDeps)(tmp);
    const capsuleId = await createIndexableCapsule(podDeps, tmp);
    return { tmp, docs: join(tmp, "docs"), deps: podDeps, capsuleId };
  }

  function connect(
    { deps, capsuleId }: Pod,
    body: Record<string, unknown>,
    target: string = capsuleId,
  ): Promise<RouteResult> {
    return handleConnectLocalKnowledgeCapsule(
      { ...ctx("POST", body), correlationId: "corr-connect", params: { capsuleId: target } },
      deps,
    );
  }

  function rebind(
    { deps, capsuleId }: Pod,
    rootPath: string,
    sourceId = "src-logged",
  ): Promise<RouteResult> {
    return handleRebindLocalKnowledgeCapsuleSource(
      {
        ...ctx("PATCH", { rootPath }),
        correlationId: "corr-connect",
        params: { capsuleId, sourceId },
      },
      deps,
    );
  }

  const folder = (rootPath: string): Record<string, unknown> => ({
    scope: { kind: "folder", rootPath, recursive: true },
  });
  const files = (rootPath: string, ...names: string[]): Record<string, unknown> => ({
    scope: { kind: "files", rootPath, files: names },
  });

  // Exactly one line per attempt, under the request's id, with neither a path nor the raw pod id.
  async function connectLine(
    subject: Pod,
    act: () => Promise<RouteResult>,
  ): Promise<{ readonly status: number; readonly line: ServerLogEvent }> {
    const sink = capture();
    const { status } = await act();
    expect(sink.events.filter((event) => event.op === SOURCE_CONNECT)).toHaveLength(1);
    const line = lineFor(sink, SOURCE_CONNECT);
    expect(line.correlationId).toBe("corr-connect");
    const persisted = formatActivityLogProofLine(line);
    const proof = expectActivityLogProof("local-knowledge.source.connect.line", persisted);
    expect(proof.capsuleIdDigest).toMatch(/^[0-9a-f]{16}$/u);
    expect(persisted).not.toContain(subject.tmp);
    expect(persisted).not.toContain(subject.capsuleId);
    expect(persisted).not.toMatch(/note\.md|\.env/u);
    return { status, line };
  }

  it("tells a typed file from a picked one and a new source from one that was there", async () => {
    const subject = await pod();
    const { docs } = subject;
    writeFileSync(join(docs, "other.md"), "# Other\n", "utf8");
    const repository = { scope: { kind: "repository", repositoryRoot: docs } };
    const cases = [
      [folder(join(docs, "note.md")), 201, "files", true, "connected"],
      [files(docs, "note.md"), 200, "files", false, "already-connected"],
      [files(docs, "other.md"), 201, "files", false, "connected"],
      [folder(docs), 200, "folder", false, "already-connected"],
      [repository, 201, "repository", false, "connected"],
    ] as const;
    for (const [body, status, scopeKind, typedFile, outcome] of cases) {
      const answer = await connectLine(subject, () => connect(subject, body));
      expect(answer.status).toBe(status);
      expect(answer.line).toMatchObject({
        level: "info",
        extra: { route: "connect", scopeKind, typedFile, outcome },
      });
      expect(answer.line.errorKind).toBeUndefined();
      expect(answer.line.extra).not.toHaveProperty("reason");
    }
  });

  it("names why a connect was refused", async () => {
    const subject = await pod();
    const { tmp, docs } = subject;
    writeFileSync(join(docs, ".env"), "TOKEN=x\n", "utf8");
    mkdirSync(join(tmp, ".ssh"));
    const oversized = join(docs, "huge.md");
    writeFileSync(oversized, "x", "utf8");
    truncateSync(oversized, DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRawFileBytes + 1);
    const link = join(tmp, "link-to-note");
    symlinkSync(join(docs, "note.md"), link);
    const cases = [
      [folder(join(docs, ".env")), "files", true, "denied-file", "authority-denied"],
      [files(docs, "note.md", ".env"), "files", false, "denied-file", "authority-denied"],
      [folder(join(tmp, ".ssh")), "folder", false, "denied-location", "authority-denied"],
      [folder(join(tmp, "gone")), "folder", false, "path-unavailable", "invalid-request"],
      [files(docs, "gone.md"), "files", false, "path-unavailable", "invalid-request"],
      [folder(link), "folder", false, "not-a-folder", "invalid-request"],
      [folder(oversized), "files", true, "file-too-large", "invalid-request"],
      [{ scope: "docs" }, "unknown", false, "invalid-request", "invalid-request"],
    ] as const;
    for (const [body, scopeKind, typedFile, reason, errorKind] of cases) {
      const { status, line } = await connectLine(subject, () => connect(subject, body));
      expect(status, reason).toBe(400);
      expect(line).toMatchObject({
        level: "warn",
        errorKind,
        extra: { route: "connect", scopeKind, typedFile, outcome: "refused", reason },
      });
    }
  });

  it("names a missing pod, a request that is too large and a broad folder", async () => {
    const subject = await pod();
    const { tmp, docs } = subject;
    const gone = await connectLine(subject, () => connect(subject, folder(docs), "no-such-pod"));
    expect(gone.status).toBe(404);
    expect(gone.line).toMatchObject({
      level: "warn",
      errorKind: "invalid-request",
      extra: { scopeKind: "folder", outcome: "refused", reason: "capsule-not-found" },
    });

    const large = await connectLine(subject, () =>
      connect(subject, { displayName: "x".repeat(40_000) }),
    );
    expect(large.status).toBe(413);
    expect(large.line).toMatchObject({
      level: "warn",
      extra: { scopeKind: "unknown", outcome: "refused", reason: "body-too-large" },
    });

    const broad = join(tmp, "everything");
    mkdirSync(broad);
    for (let index = 0; index <= 500; index += 1) {
      writeFileSync(join(broad, `n-${String(index)}.md`), "# N\n", "utf8");
    }
    const asked = await connectLine(subject, () => connect(subject, folder(broad)));
    expect(asked.status).toBe(200);
    expect(asked.line).toMatchObject({
      level: "info",
      extra: { scopeKind: "folder", outcome: "confirmation-required" },
    });
  });

  it("records a store that cannot be read as a failure with its class and frames", async () => {
    const subject = await pod();
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: subject.tmp }),
    });
    store._internal.db.prepare("UPDATE knowledge_sources SET scope_json = 'null'").run();
    store.close();
    const { status, line } = await connectLine(subject, () =>
      connect(subject, folder(subject.docs)),
    );
    expect(status).toBe(503);
    expect(line).toMatchObject({
      level: "error",
      errorKind: "unavailable",
      extra: {
        scopeKind: "folder",
        outcome: "failed",
        reason: "store-failed",
        failureKind: "KnowledgeStoreError",
      },
    });
    expect(line.extra?.frames).not.toHaveLength(0);
  });

  it("records an unexpected error as a failure and still lets it through", async () => {
    const subject = await pod();
    // A folder where the store file belongs is refused before it is opened.
    const dbPath = resolveKnowledgeStorePath({ runtimeStateDir: subject.tmp });
    rmSync(dbPath);
    mkdirSync(dbPath);
    const { line } = await connectLine(subject, async () => {
      await expect(connect(subject, folder(subject.docs))).rejects.toThrow("state path refused");
      return { status: 500, body: {} };
    });
    expect(line).toMatchObject({
      level: "error",
      errorKind: "internal",
      extra: { outcome: "failed", reason: "internal" },
    });
    expect(line.extra?.frames).not.toHaveLength(0);
  });

  it("keeps a source connected when only the answer could not be built", async () => {
    const subject = await pod();
    const deps: UiHandlerDeps = {
      ...subject.deps,
      get localKnowledgeOcrAdapter(): never {
        throw new TypeError("no adapter");
      },
    };
    const { line } = await connectLine(subject, async () => {
      const answer = connect({ ...subject, deps }, folder(join(subject.docs, "note.md")));
      await expect(answer).rejects.toThrow("no adapter");
      return { status: 500, body: {} };
    });
    expect(line).toMatchObject({ level: "info", extra: { outcome: "connected" } });
  });

  it("writes the same line when a source is reconnected", async () => {
    const subject = await pod();
    const { tmp, docs } = subject;
    const moved = join(tmp, "moved");
    mkdirSync(moved);
    const taken = join(tmp, "taken");
    mkdirSync(taken);
    expect((await connect(subject, folder(taken))).status).toBe(201);
    const refused = (reason: string): Record<string, string> => ({ outcome: "refused", reason });
    const cases = [
      [docs, "src-logged", 200, "folder", { outcome: "already-connected" }],
      [moved, "src-logged", 200, "folder", { outcome: "connected" }],
      [taken, "src-logged", 409, "folder", refused("duplicate-source")],
      [moved, "src-gone", 404, "unknown", refused("source-not-found")],
      [" ", "src-logged", 400, "unknown", refused("invalid-request")],
      [join(tmp, "gone"), "src-logged", 400, "folder", refused("path-unavailable")],
    ] as const;
    for (const [root, sourceId, status, scopeKind, extra] of cases) {
      const answer = await connectLine(subject, () => rebind(subject, root, sourceId));
      expect(answer.status).toBe(status);
      expect(answer.line).toMatchObject({
        extra: { route: "rebind", scopeKind, typedFile: false, ...extra },
      });
    }
  });

  it("names a running indexing job as the reason a source is not reconnected", async () => {
    const gate = createGate<OpenAIEmbeddingOutcome>();
    const subject = await pod((tmp) => embeddingGatedDeps(tmp, gate));
    await startIndexing(subject.deps, subject.capsuleId);
    await gate.reached;

    const { status, line } = await connectLine(subject, () => rebind(subject, subject.docs));

    gate.release(SCALAR_EMBEDDING);
    await awaitDetachedCapsuleIndexing(subject.capsuleId);
    expect(status).toBe(409);
    expect(line).toMatchObject({
      errorKind: "conflict",
      extra: { route: "rebind", outcome: "refused", reason: "indexing-running" },
    });
  });
});

describe("a repository pod refresh that waits for its turn", () => {
  async function repositoryPod(deps: UiHandlerDeps, tmp: string): Promise<KnowledgeCapsuleId> {
    const repositoryRoot = join(tmp, "repo");
    mkdirSync(repositoryRoot, { recursive: true });
    writeFileSync(join(repositoryRoot, "app.ts"), "export const retries = 3;\n", "utf8");
    const capsuleId = await createCapsule(deps);
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    addSourceToCapsule(store, capsuleId, {
      id: "src-repository" as KnowledgeSourceId,
      displayName: "Repository",
      tags: [],
      scope: { kind: "repository", repositoryRoot },
    });
    store.close();
    return capsuleId;
  }

  // The routes refuse a second run of a pod, so the refresh in front comes from outside of them. It
  // has the turn as soon as this returns and keeps it until the pod is free.
  function refreshInFront(tmp: string, capsuleId: KnowledgeCapsuleId): Promise<void> {
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    const running = refreshRepositoryPod({
      store,
      capsuleId,
      sourceId: "src-repository" as KnowledgeSourceId,
      parserRegistry: createDefaultParserRegistry(),
      embeddingAdapter: localKnowledgeEmbeddingAdapterForProvider(
        scalarEmbeddingDeps(tmp),
        embeddingProvider(),
      ),
      workspaceFs: nodeWorkspaceFs,
    });
    return running.then(
      () => {
        store.close();
      },
      (error: unknown) => {
        store.close();
        throw error;
      },
    );
  }

  async function queuedLine(sink: BufferedServerLogSink): Promise<ServerLogEvent> {
    await vi.waitFor(() => {
      expect(sink.events.some((event) => event.op === "indexing.source.refresh-turn")).toBe(true);
    });
    return lineFor(sink, "indexing.source.refresh-turn");
  }

  it("writes the wait under the refresh request's id", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await repositoryPod(deps, tmp);
    const sink = capture();
    const release = holdPodForIndexing(capsuleId);
    const first = refreshInFront(tmp, capsuleId);
    const waiting = refreshIndex(deps, capsuleId);

    expect(await queuedLine(sink)).toMatchObject({
      correlationId: "corr-refresh",
      extra: { phase: "queued" },
    });
    release();
    await first;
    expect((await waiting).status).toBe(200);
  });

  it("writes the wait of a detached start under its launch id", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await repositoryPod(deps, tmp);
    const sink = capture();
    const release = holdPodForIndexing(capsuleId);
    const first = refreshInFront(tmp, capsuleId);
    const accepted = await startIndexing(deps, capsuleId, "corr-start");
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(202);

    // A repository pod mints no job id up front: the launch line names the run's id.
    const launched = lineFor(sink, RUN_LAUNCHED).correlationId;
    expect(await queuedLine(sink)).toMatchObject({ correlationId: launched });
    release();
    await first;
    await awaitDetachedCapsuleIndexing(capsuleId);
  });
});

describe("a damaged job history entry", () => {
  it("is named once, under the request, without its content", async () => {
    const tmp = tempWorkspace();
    const deps = scalarEmbeddingDeps(tmp);
    const capsuleId = await createCapsule(deps);
    const store = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    store._internal.db
      .prepare(
        "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, status, total_documents, processed_documents, failed_documents, skipped_documents, cancellation_requested) VALUES ('job-damaged', :c, '{broken', 1, 'failed', 0, 0, 0, 0, 0)",
      )
      .run({ c: capsuleId });
    store.close();
    const record = vi.fn();

    const result = await handleGetLocalKnowledgeCapsule(
      { ...ctx("GET"), correlationId: "corr-detail", params: { capsuleId } },
      { ...deps, diagnostics: { record } },
    );

    expect(result.status).toBe(200);
    expect(record).toHaveBeenCalledOnce();
    expect(record.mock.calls[0]?.[0]).toMatchObject({
      correlationId: "corr-detail",
      operation: "local-knowledge.job-history",
      source: "local-knowledge.damaged-job-entry",
    });
    expect(JSON.stringify(record.mock.calls)).not.toContain("{broken");

    // Healthy entries, also an empty source list, are not reported.
    record.mockClear();
    const reopened = openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: tmp }),
    });
    reopened._internal.db
      .prepare("UPDATE indexing_jobs SET source_ids_json = '[]', status = 'queued'")
      .run();
    reopened.close();
    await handleGetLocalKnowledgeCapsule(
      { ...ctx("GET"), params: { capsuleId } },
      { ...deps, diagnostics: { record } },
    );
    expect(record).not.toHaveBeenCalled();
  });
});
