import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  formatActivityLogProofLine,
  expectActivityLogProof,
} from "../../../../tests/support/activity-log-proof.js";
import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
// Issue #2242 — Confluence sync composition tests: routes + service + provider adapter + sync
// lane + local-knowledge sink, end to end. Hermetic: the transport is the in-memory Confluence
// fixture from keiko-connectors (mirroring createInMemoryManualFetcher — no atlassian.net, no
// network), custody is in-memory with synthetic secrets, embedding is a deterministic stub, and
// the store is a fresh temp SQLite file per test. Every wait awaits a condition (vi.waitFor).

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAtlassianCredentialCustody,
  createInMemoryConfluenceFixture,
  createInMemoryJiraFixture,
  type AtlassianCredentialMetadata,
  type AtlassianHttpBodyPort,
  type AtlassianHttpBodyResult,
  type ConfluenceFixturePage,
  type ConfluenceFixtureSpace,
} from "@oscharko-dev/keiko-connectors";
import { ATLASSIAN_SYNC_ITEM_MAX_BYTES } from "@oscharko-dev/keiko-connectors";
import type {
  AtlassianSyncJobState,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import {
  addSourceToCapsule,
  capsuleCanAnswer,
  getCapsule,
  readConnectorItemFingerprints,
  readConnectorSourceMetadata,
  resolveConnectorCitationTarget,
  runLocalKnowledgeRetrieval,
  startEmbeddingMigration,
} from "@oscharko-dev/keiko-local-knowledge";
import type {
  GatewayConfig,
  OpenAIEmbeddingOutcome,
  OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import type { UiHandlerDeps } from "../deps.js";
import { deferred } from "../_support.js";
import type { RouteContext, RouteResult } from "../routes.js";
import { buildRedactor } from "../deps.js";
import { createRunRegistry } from "../runs.js";
import { createInMemoryUiStore } from "../store/index.js";
import { openKnowledgeStoreForDeps } from "../local-knowledge-store-open.js";
import {
  awaitDetachedCapsuleIndexing,
  configuredProviderForCapsule,
  handleDisconnectLocalKnowledgeCapsule,
  handleGetLocalKnowledgeCapsule,
  handleListLocalKnowledgeCapsules,
  handleRemoveLocalKnowledgeCapsuleSource,
  handleStartLocalKnowledgeCapsuleIndexing,
  localKnowledgeEmbeddingAdapterForProvider,
} from "../local-knowledge-handlers.js";
import {
  handleCancelAtlassianConnectorSyncJob,
  handleGetAtlassianConnectorSyncJob,
  handleListAtlassianConnectorActivity,
  handleStartAtlassianConnectorSync,
} from "./syncRoutes.js";
import {
  AtlassianSyncJobRegistry,
  atlassianSyncJobRegistry,
  connectorIdForAuthRef,
  connectorSourceIdFor,
} from "./syncService.js";

const BASE_URL = "https://tenant.example";
const SYNTHETIC_TOKEN = ["ATATT", "sync", "route", "0123456789", "abcdefghij"].join("");
const SYNTHETIC_EMAIL = ["sync-tester", "@", "example", ".", "com"].join("");
const SECRET_BODY_MARKER = "SYNCED-PAGE-BODY-MARKER";

const TERMINAL: readonly string[] = ["succeeded", "partial", "failed", "cancelled"];

let tmp: string;

afterEach(() => {
  atlassianSyncJobRegistry.reset();
  rmSync(tmp, { recursive: true, force: true });
});

function gatewayConfig(): GatewayConfig {
  return {
    providers: [
      {
        modelId: "text-embedding-3-small",
        baseUrl: "https://gateway.example.test/v1",
        apiKey: "redacted",
        timeoutMs: 30_000,
        maxRetries: 1,
        retryBaseDelayMs: 100,
      },
    ],
    circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
  };
}

function depsFor(httpBodyPort: AtlassianHttpBodyPort): {
  readonly deps: UiHandlerDeps;
  readonly credential: AtlassianCredentialMetadata;
} {
  tmp = mkdtempSync(join(realpathSync(tmpdir()), "keiko-atl-sync-"));
  const vault = new Map<string, string>();
  const metadata = new Map<string, AtlassianCredentialMetadata>();
  const { custody } = createAtlassianCredentialCustody({
    vault: {
      get: (key): string | undefined => vault.get(key),
      set: (key, secret): void => {
        vault.set(key, secret);
      },
      delete: (key): void => {
        vault.delete(key);
      },
    },
    metadataStore: {
      insert: (entry): void => {
        metadata.set(entry.authRef, entry);
      },
      get: (authRef): AtlassianCredentialMetadata | undefined => metadata.get(authRef),
      list: (): readonly AtlassianCredentialMetadata[] => [...metadata.values()],
      delete: (authRef): boolean => metadata.delete(authRef),
    },
  });
  const credential = custody.create({
    provider: "confluence",
    displayName: "Team Wiki",
    baseUrl: BASE_URL,
    authScheme: "basic-api-token",
    accountEmail: SYNTHETIC_EMAIL,
    apiToken: SYNTHETIC_TOKEN,
  });
  const localKnowledgeEmbeddingRequest = vi.fn(
    (request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> =>
      Promise.resolve({
        ok: true,
        value: {
          vector: new Float32Array(1536).fill(1),
          modelId: request.modelId,
        },
      }),
  );
  const deps: UiHandlerDeps = {
    config: gatewayConfig(),
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store: createInMemoryUiStore(),
    uiDbPath: join(tmp, "keiko-ui.db"),
    localKnowledgeEmbeddingRequest,
    atlassianConnectorCredentials: {
      custody,
      httpPortFactory: () => () => Promise.resolve({ kind: "response", status: 200 }),
      httpBodyPortFactory: () => httpBodyPort,
    },
  };
  return { deps, credential };
}

function jsonRequest(body: Record<string, unknown> | undefined, method: string): IncomingMessage {
  const bytes = body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")];
  const req = Readable.from(bytes) as IncomingMessage;
  req.method = method;
  req.headers = { "content-type": "application/json", "x-keiko-csrf": "1" };
  return req;
}

function ctxFor(
  method: string,
  params: Record<string, string>,
  body?: Record<string, unknown>,
): RouteContext {
  return {
    correlationId: undefined,
    req: jsonRequest(body, method),
    res: {} as never,
    params,
    url: new URL("http://127.0.0.1/api/atlassian-connectors/sync-jobs"),
  };
}

// The AC-1 fixture space: ≥30 healthy pages in a nested tree (each page parents onto the
// previous one three levels deep, exactly as the v2 listing reports hierarchy) with comments,
// plus one oversized page, one 403 page, and one malformed-body page.
function fixtureSpace(): ConfluenceFixtureSpace {
  const healthy: ConfluenceFixturePage[] = Array.from({ length: 30 }, (_, index) => {
    const id = index + 1;
    return {
      pageId: String(id),
      title: id === 1 ? "Deployment Guide" : `Page ${String(id)}`,
      storageBody:
        id === 1
          ? `<h1>Deployment Guide</h1><p>${SECRET_BODY_MARKER} the deployment pipeline runs on merge.</p>`
          : `<h2>Section ${String(id)}</h2><p>Content of page ${String(id)} in the nested tree.</p>`,
      ...(id === 1 ? { comments: ["<p>Remember to page the on-call channel first.</p>"] } : {}),
      ...(id > 1 ? { parentId: String(((id - 2) % 3) + 1) } : {}),
      webuiPath: `/wiki/spaces/ENG/pages/${String(id)}`,
    };
  });
  return {
    key: "ENG",
    id: "100",
    pages: [
      ...healthy,
      {
        pageId: "31",
        title: "Oversized Page",
        storageBody: "<p>" + "x".repeat(ATLASSIAN_SYNC_ITEM_MAX_BYTES) + "</p>",
      },
      { pageId: "32", title: "Restricted Page", storageBody: "<p>denied</p>", bodyStatus: 403 },
      { pageId: "33", title: "Broken Page", storageBody: "<p>broken</p>", malformedBody: true },
    ],
  };
}

function startedJob(result: RouteResult): { job: AtlassianSyncJobState; capsuleId: string } {
  expect(result.status).toBe(202);
  return result.body as { job: AtlassianSyncJobState; capsuleId: string };
}

async function awaitTerminal(jobId: string): Promise<AtlassianSyncJobState> {
  await vi.waitFor(
    () => {
      const job = atlassianSyncJobRegistry.get(jobId);
      expect(TERMINAL).toContain(job?.state.status ?? "missing");
    },
    { timeout: 30_000, interval: 10 },
  );
  const job = atlassianSyncJobRegistry.get(jobId);
  if (job === undefined) throw new Error("job vanished");
  return job.state;
}

async function startSync(
  deps: UiHandlerDeps,
  credential: AtlassianCredentialMetadata,
  body: Record<string, unknown>,
): Promise<{ job: AtlassianSyncJobState; capsuleId: string }> {
  const result = await handleStartAtlassianConnectorSync(
    ctxFor("POST", { authRef: credential.authRef }, body),
    deps,
  );
  return startedJob(result);
}

describe("Confluence sync — initial run over the AC fixture space", () => {
  it("syncs 30 healthy pages, skips the oversized/403/malformed pages with exact counts, and stays retrievable + citable", async () => {
    const port = createInMemoryConfluenceFixture({ baseUrl: BASE_URL, spaces: [fixtureSpace()] });
    const { deps, credential } = depsFor(port);
    const started = await startSync(deps, credential, {
      spaceKeys: ["ENG"],
      displayName: "Engineering Wiki",
    });
    const terminal = await awaitTerminal(started.job.jobId);

    // The run reaches partial — never a silent abort — with the exact AC counts.
    expect(terminal.status).toBe("partial");
    if (terminal.status !== "partial") return;
    expect(terminal.changeSummary.counts).toEqual({
      addedItems: 30,
      changedItems: 0,
      removedItems: 0,
      unchangedItems: 0,
      failedItems: 2,
      deniedItems: 1,
    });
    expect([...terminal.failureReasons].sort()).toEqual([
      "bounds-exceeded",
      "malformed-payload",
      "permission-denied",
    ]);
    expect(terminal.progress).toMatchObject({
      enumeratedItems: 33,
      fetchedItems: 30,
      skippedItems: 3,
      failedItems: 3,
    });

    // Poll route returns the same contract state.
    const polled = await handleGetAtlassianConnectorSyncJob(
      ctxFor("GET", { jobId: started.job.jobId }),
      deps,
    );
    expect(polled.status).toBe(200);
    expect((polled.body as { job: AtlassianSyncJobState }).job.status).toBe("partial");

    // The pod is a degraded-but-usable Knowledge Pod with the synced content retrievable through
    // the ONE shared retrieval path, cited by page title with a provider click-through link.
    const opened = openKnowledgeStoreForDeps(deps);
    try {
      const capsule = getCapsule(opened.store, started.capsuleId as KnowledgeCapsuleId);
      expect(capsule).toBeDefined();
      if (capsule === undefined) return;
      const provider = configuredProviderForCapsule(deps, capsule);
      expect(provider).toBeDefined();
      if (provider === undefined) return;
      const adapter = localKnowledgeEmbeddingAdapterForProvider(deps, provider);
      const retrieval = await runLocalKnowledgeRetrieval(
        { store: opened.store, embeddingAdapter: adapter, centralEmbeddingModel: undefined },
        { text: "How does the deployment pipeline run?", capsuleId: capsule.id, topK: 5 },
      );
      expect(retrieval.noEvidence).toBe(false);
      const deployment = retrieval.references.find(
        (ref) => ref.citation.safeDisplayName === "Deployment Guide",
      );
      expect(deployment).toBeDefined();
      if (deployment === undefined) return;
      const target = resolveConnectorCitationTarget(opened.store, {
        capsuleId: capsule.id,
        sourceId: connectorSourceIdFor(capsule.id),
        documentId: deployment.citation.documentId,
      });
      expect(target).toMatchObject({
        ok: true,
        target: "https://tenant.example/wiki/spaces/ENG/pages/1",
        pageTitle: "Deployment Guide",
      });
    } finally {
      opened.close();
    }
  });

  it("refuses a re-sync before contacting the provider when no search model is configured", async () => {
    const port = vi.fn(
      createInMemoryConfluenceFixture({ baseUrl: BASE_URL, spaces: [fixtureSpace()] }),
    );
    const { deps, credential } = depsFor(port);
    const started = await startSync(deps, credential, { spaceKeys: ["ENG"] });
    await awaitTerminal(started.job.jobId);
    port.mockClear();

    const rejected = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: credential.authRef }, { capsuleId: started.capsuleId }),
      { ...deps, config: { ...gatewayConfig(), providers: [] } },
    );
    if (rejected.status === 202) await awaitTerminal(startedJob(rejected).job.jobId);

    expect(rejected).toMatchObject({
      status: 409,
      body: { error: { code: "EMBEDDING_UNAVAILABLE" } },
    });
    expect(port).not.toHaveBeenCalled();
  });

  it("projects the active connector job on fresh Pod reads so another window can pause it", async () => {
    const entered = deferred<undefined>();
    const release = deferred<undefined>();
    const fixture = createInMemoryConfluenceFixture({
      baseUrl: BASE_URL,
      spaces: [fixtureSpace()],
    });
    const { deps, credential } = depsFor(async (request) => {
      entered.resolve(undefined);
      await release.promise;
      return fixture(request);
    });
    const { job, capsuleId } = await startSync(deps, credential, { spaceKeys: ["ENG"] });
    const overview = (): RouteContext => ctxFor("GET", {});
    const detail = (): RouteContext => ctxFor("GET", { capsuleId });
    const otherGraph = { ...deps, atlassianSyncJobRegistry: new AtlassianSyncJobRegistry() };
    try {
      await entered.promise;
      expect((await handleListLocalKnowledgeCapsules(overview(), deps)).body).toMatchObject({
        capsules: [{ id: capsuleId, activeSyncJobId: job.jobId }],
      });
      expect((await handleGetLocalKnowledgeCapsule(detail(), deps)).body).toMatchObject({
        activeSyncJobId: job.jobId,
      });
      expect((await handleGetLocalKnowledgeCapsule(detail(), otherGraph)).body).not.toHaveProperty(
        "activeSyncJobId",
      );
    } finally {
      const paused = await handleCancelAtlassianConnectorSyncJob(
        ctxFor("POST", { jobId: job.jobId }),
        deps,
      );
      release.resolve(undefined);
      expect(paused.status).toBe(202);
      expect((await awaitTerminal(job.jobId)).status).toBe("cancelled");
    }
    expect((await handleGetLocalKnowledgeCapsule(detail(), deps)).body).not.toHaveProperty(
      "activeSyncJobId",
    );
  });

  it("re-syncs through the persisted approved scope and refuses scope input on re-sync", async () => {
    const port = createInMemoryConfluenceFixture({ baseUrl: BASE_URL, spaces: [fixtureSpace()] });
    const { deps, credential } = depsFor(port);
    const started = await startSync(deps, credential, { spaceKeys: ["ENG"] });
    await awaitTerminal(started.job.jobId);

    const rejected = await handleStartAtlassianConnectorSync(
      ctxFor(
        "POST",
        { authRef: credential.authRef },
        { capsuleId: started.capsuleId, spaceKeys: ["OTHER"] },
      ),
      deps,
    );
    expect(rejected.status).toBe(400);

    const resync = await startSync(deps, credential, { capsuleId: started.capsuleId });
    const terminal = await awaitTerminal(resync.job.jobId);
    expect(terminal.status).toBe("partial");
    if (terminal.status !== "partial") return;
    // Unchanged upstream: every healthy page is unchanged, nothing re-indexes, failures repeat.
    expect(terminal.changeSummary.counts).toMatchObject({
      addedItems: 0,
      changedItems: 0,
      removedItems: 0,
      unchangedItems: 30,
    });
    expect(terminal.progress.indexedItems).toBe(0);
  });

  it("rechecks the whole approved Jira scope when its last index needs revalidation", async () => {
    const port = vi.fn(
      createInMemoryJiraFixture({
        baseUrl: BASE_URL,
        projects: [
          {
            key: "ENG",
            issues: [
              {
                issueId: "101",
                key: "ENG-1",
                summary: "Previous work",
                updated: "2025-11-07T10:00:00.000+0000",
              },
              {
                issueId: "102",
                key: "ENG-2",
                summary: "Current work",
                updated: "2025-11-09T10:00:00.000+0000",
              },
            ],
          },
        ],
      }),
    );
    const { deps } = depsFor(port);
    const jira = deps.atlassianConnectorCredentials?.custody.create({
      provider: "jira",
      displayName: "Team Jira",
      baseUrl: BASE_URL,
      authScheme: "basic-api-token",
      accountEmail: SYNTHETIC_EMAIL,
      apiToken: SYNTHETIC_TOKEN,
    });
    if (jira === undefined) throw new Error("the Jira credential was never stored");
    const started = await startSync(deps, jira, { projectKeys: ["ENG"] });
    expect((await awaitTerminal(started.job.jobId)).status).toBe("succeeded");
    port.mockClear();

    const healthy = await startSync(deps, jira, { capsuleId: started.capsuleId });
    await awaitTerminal(healthy.job.jobId);
    expect(
      port.mock.calls.some(([request]) => new URL(request.url).pathname.endsWith("/issue/101")),
    ).toBe(false);
    port.mockClear();

    const opened = openKnowledgeStoreForDeps(deps);
    try {
      opened.store._internal.db
        .prepare("UPDATE capsules SET lifecycle_state = 'error' WHERE id = ?")
        .run(started.capsuleId);
    } finally {
      opened.close();
    }

    const recheck = await startSync(deps, jira, { capsuleId: started.capsuleId });
    expect((await awaitTerminal(recheck.job.jobId)).status).toBe("succeeded");
    expect(
      port.mock.calls.some(([request]) => new URL(request.url).pathname.endsWith("/issue/101")),
    ).toBe(true);
  });

  it.each(["timeout", "missing"] as const)(
    "keeps the previous index available only on a known temporary enumeration failure (%s)",
    async (failure) => {
      const space = fixtureSpace();
      const provider = createInMemoryConfluenceFixture({
        baseUrl: BASE_URL,
        spaces: [{ ...space, pages: space.pages.slice(0, 1) }],
      });
      let refresh = false;
      const { deps, credential } = depsFor((request) => {
        if (!refresh) return provider(request);
        const outcome: AtlassianHttpBodyResult =
          failure === "timeout"
            ? { kind: "timeout" }
            : { kind: "response", status: 404, bodyText: "", bodyBytes: 0, truncated: false };
        return Promise.resolve(outcome);
      });
      const initial = await startSync(deps, credential, { spaceKeys: ["ENG"] });
      expect((await awaitTerminal(initial.job.jobId)).status).toBe("succeeded");
      refresh = true;
      const { job } = await startSync(deps, credential, { capsuleId: initial.capsuleId });
      expect((await awaitTerminal(job.jobId)).status).toBe("failed");
      const opened = openKnowledgeStoreForDeps(deps);
      try {
        const capsule = getCapsule(opened.store, initial.capsuleId as KnowledgeCapsuleId);
        expect(capsule).toBeDefined();
        expect(capsule !== undefined && capsuleCanAnswer(opened.store, capsule)).toBe(
          failure === "timeout",
        );
      } finally {
        opened.close();
      }
    },
  );

  it("keeps a removed source disconnected when its outstanding fetch finishes", async () => {
    const space = fixtureSpace();
    const port = createInMemoryConfluenceFixture({
      baseUrl: BASE_URL,
      spaces: [{ ...space, pages: space.pages.slice(0, 1) }],
    });
    const fetching = deferred<undefined>();
    const proceed = deferred<undefined>();
    let holdFetch = false;
    const { deps, credential } = depsFor(async (request) => {
      if (holdFetch) {
        fetching.resolve(undefined);
        await proceed.promise;
      }
      return port(request);
    });
    const initial = await startSync(deps, credential, { spaceKeys: ["ENG"] });
    expect((await awaitTerminal(initial.job.jobId)).status).toBe("succeeded");
    const capsuleId = initial.capsuleId as KnowledgeCapsuleId;
    const sourceId = connectorSourceIdFor(capsuleId);
    holdFetch = true;
    const refresh = await startSync(deps, credential, { capsuleId });
    await fetching.promise;
    let removed: RouteResult;
    try {
      removed = await handleRemoveLocalKnowledgeCapsuleSource(
        ctxFor("DELETE", { capsuleId, sourceId }, { confirm: true }),
        deps,
      );
    } finally {
      proceed.resolve(undefined);
    }
    expect(removed.status).toBe(200);
    expect((await awaitTerminal(refresh.job.jobId)).status).toBe("failed");
    const opened = openKnowledgeStoreForDeps(deps);
    try {
      expect(getCapsule(opened.store, capsuleId)).toMatchObject({
        sourceIds: [],
        lifecycleState: "draft",
      });
      expect(readConnectorSourceMetadata(opened.store, capsuleId, sourceId)).toBeUndefined();
      expect(readConnectorItemFingerprints(opened.store, capsuleId, sourceId).size).toBe(0);
    } finally {
      opened.close();
    }
  });
});

describe("Confluence sync — degradation and redaction", () => {
  it("maps a revoked token (401) to a failed job, an unavailable pod with remediation, and a scanned-clean activity record", async () => {
    const port = createInMemoryConfluenceFixture({
      baseUrl: BASE_URL,
      spaces: [fixtureSpace()],
      override: () => ({
        kind: "response",
        status: 401,
        bodyText: "",
        bodyBytes: 0,
        truncated: false,
      }),
    });
    const { deps, credential } = depsFor(port);
    // Route responses are captured whole so the redaction scan covers every wire surface the
    // client can observe — the 202 start-response, the poll response, the activity list, and the
    // pod summary the UI reads — not only the internal job/registry state.
    const startRouteResult = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: credential.authRef }, { spaceKeys: ["ENG"] }),
      deps,
    );
    expect(startRouteResult.status).toBe(202);
    const started = startedJob(startRouteResult);
    const terminal = await awaitTerminal(started.job.jobId);
    expect(terminal.status).toBe("failed");
    if (terminal.status !== "failed") return;
    expect(terminal.failureReason).toBe("auth-failed");
    expect(terminal.changeSummary.counts.addedItems).toBe(0);

    const polledResult = await handleGetAtlassianConnectorSyncJob(
      ctxFor("GET", { jobId: started.job.jobId }),
      deps,
    );

    let podSummary: unknown;
    let capsuleRecord: unknown;
    const opened = openKnowledgeStoreForDeps(deps);
    try {
      const capsule = getCapsule(opened.store, started.capsuleId as KnowledgeCapsuleId);
      expect(capsule).toBeDefined();
      if (capsule === undefined) return;
      capsuleRecord = capsule;
      const { buildKnowledgePodSummary } = await import("@oscharko-dev/keiko-local-knowledge");
      const summary = buildKnowledgePodSummary(opened.store, capsule);
      podSummary = summary;
      expect(summary.readiness).toBe("unavailable");
      expect(
        summary.degradationReasons.some((reason) =>
          reason.includes("verify or rotate the Atlassian credential"),
        ),
      ).toBe(true);
    } finally {
      opened.close();
    }

    const activityResult = await handleListAtlassianConnectorActivity(
      ctxFor("GET", { authRef: credential.authRef }),
      deps,
    );
    expect(activityResult.status).toBe(200);
    const activity = (activityResult.body as { activity: readonly unknown[] }).activity;
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({
      actionType: "sync-space",
      outcome: "failed",
      reasonCode: "auth-failed",
      provider: "confluence",
    });

    // Scanned redaction assertion covering every observable wire surface (start route body, poll
    // route body, activity list body, sync-job registry, capsule and pod summary the UI reads) and
    // the terminal job state. If a token, account email, or a page-body marker leaked into ANY of
    // these surfaces, this assertion catches it.
    const scanned = JSON.stringify({
      startRouteBody: startRouteResult.body,
      pollRouteBody: polledResult.body,
      activityRouteBody: activityResult.body,
      job: terminal,
      activity,
      registry: atlassianSyncJobRegistry.listActivity(
        (activity[0] as { connectorId: string }).connectorId,
      ),
      capsule: capsuleRecord,
      podSummary,
    });
    expect(scanned).not.toContain(SYNTHETIC_TOKEN);
    expect(scanned).not.toContain(SYNTHETIC_EMAIL);
    expect(scanned).not.toContain(SECRET_BODY_MARKER);
    // Positive control: the marker string must actually exist in scope so the negative assertion
    // above cannot silently pass because the marker was never present anywhere to leak.
    expect(SECRET_BODY_MARKER.length).toBeGreaterThan(0);
  });

  it("keeps token bytes and page bodies out of the successful-run wire payloads too", async () => {
    const port = createInMemoryConfluenceFixture({ baseUrl: BASE_URL, spaces: [fixtureSpace()] });
    const { deps, credential } = depsFor(port);
    const startRouteResult = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: credential.authRef }, { spaceKeys: ["ENG"] }),
      deps,
    );
    const started = startedJob(startRouteResult);
    const terminal = await awaitTerminal(started.job.jobId);
    const polledResult = await handleGetAtlassianConnectorSyncJob(
      ctxFor("GET", { jobId: started.job.jobId }),
      deps,
    );
    const activityResult = await handleListAtlassianConnectorActivity(
      ctxFor("GET", { authRef: credential.authRef }),
      deps,
    );
    // On the successful path, the sync ingests SECRET_BODY_MARKER into the local Knowledge store —
    // it must remain confined to the retrieval-store body and never surface in wire payloads.
    const scanned = JSON.stringify({
      startRouteBody: startRouteResult.body,
      pollRouteBody: polledResult.body,
      activityRouteBody: activityResult.body,
      job: terminal,
    });
    expect(scanned).not.toContain(SYNTHETIC_TOKEN);
    expect(scanned).not.toContain(SYNTHETIC_EMAIL);
    expect(scanned).not.toContain(SECRET_BODY_MARKER);
  });

  it("cancels an in-flight run at the next page boundary and leaves nothing applied", async () => {
    let firstRequestStarted: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      firstRequestStarted = resolve;
    });
    const blockingPort: AtlassianHttpBodyPort = (request) =>
      new Promise<AtlassianHttpBodyResult>((resolve) => {
        firstRequestStarted?.();
        request.signal?.addEventListener("abort", () => {
          resolve({ kind: "timeout" });
        });
      });
    const { deps, credential } = depsFor(blockingPort);
    const started = await startSync(deps, credential, { spaceKeys: ["ENG"] });
    await gate;
    const cancelResult = await handleCancelAtlassianConnectorSyncJob(
      ctxFor("POST", { jobId: started.job.jobId }),
      deps,
    );
    expect(cancelResult.status).toBe(202);
    const terminal = await awaitTerminal(started.job.jobId);
    expect(terminal.status).toBe("cancelled");
    if (terminal.status !== "cancelled") return;
    expect(terminal.changeSummary.counts.addedItems).toBe(0);

    // The pod shell survives untouched as a draft with its approved scope.
    const opened = openKnowledgeStoreForDeps(deps);
    try {
      const capsule = getCapsule(opened.store, started.capsuleId as KnowledgeCapsuleId);
      expect(capsule?.lifecycleState).toBe("draft");
    } finally {
      opened.close();
    }
  });

  it("does not resurrect the registry when graph disposal races an in-flight run (#2906 round 3)", async () => {
    // Regression for the detached-setImmediate bug: startAtlassianSyncJob schedules executeSyncJob
    // via setImmediate, capturing this run's deps/registry by closure. createUiHandlerDispose
    // (deps.ts) calls registry.reset() on graph disposal; before the fix, a still-in-flight job
    // would resurrect the cleared registry (recordActivity) once its aborted fetch unwound.
    let firstRequestStarted: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      firstRequestStarted = resolve;
    });
    const blockingPort: AtlassianHttpBodyPort = (request) =>
      new Promise<AtlassianHttpBodyResult>((resolve) => {
        firstRequestStarted?.();
        // Not retried (only a `{kind:"response"}` with a 429/5xx status is retried -- see
        // createBudgetedRetryingPort), so this unwinds without any real backoff timer.
        request.signal?.addEventListener("abort", () => {
          resolve({ kind: "timeout" });
        });
      });
    const { deps, credential } = depsFor(blockingPort);
    const started = await startSync(deps, credential, { spaceKeys: ["ENG"] });
    await gate;

    // Simulate the graph being disposed while the run is still mid-flight -- exactly what
    // createUiHandlerDispose does to atlassianSyncJobRegistry on dispose().
    atlassianSyncJobRegistry.reset();

    // Let the aborted fetch unwind and (pre-fix) resurrect the registry. No real timers are
    // involved (see above), so draining already-queued turns is sufficient and deterministic.
    for (let turn = 0; turn < 25; turn += 1) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }

    expect(atlassianSyncJobRegistry.jobCount).toBe(0);
    const connectorId = connectorIdForAuthRef(credential.authRef);
    expect(atlassianSyncJobRegistry.listActivity(connectorId)).toEqual([]);

    // Persistence must stay untouched too: the pod shell survives as an unmodified draft.
    const opened = openKnowledgeStoreForDeps(deps);
    try {
      const capsule = getCapsule(opened.store, started.capsuleId as KnowledgeCapsuleId);
      expect(capsule?.lifecycleState).toBe("draft");
    } finally {
      opened.close();
    }
  });
});

describe("Confluence sync — request validation fail-closed", () => {
  it("answers 404 for unknown credentials and jobs, 400 for invalid bodies, 503 when unconfigured", async () => {
    const port = createInMemoryConfluenceFixture({ baseUrl: BASE_URL, spaces: [fixtureSpace()] });
    const { deps, credential } = depsFor(port);

    const unknownCred = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: "atlassian-cred:AAAAAAAAAAAAAAAAAAAAAA" }, { spaceKeys: ["ENG"] }),
      deps,
    );
    expect(unknownCred.status).toBe(404);

    const badKeys = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: credential.authRef }, { spaceKeys: ["not a key!"] }),
      deps,
    );
    expect(badKeys.status).toBe(400);

    const emptyKeys = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: credential.authRef }, { spaceKeys: [] }),
      deps,
    );
    expect(emptyKeys.status).toBe(400);

    const unexpectedField = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: credential.authRef }, { spaceKeys: ["ENG"], scope: "wide" }),
      deps,
    );
    expect(unexpectedField.status).toBe(400);

    const unknownJob = await handleGetAtlassianConnectorSyncJob(
      ctxFor("GET", { jobId: "job-does-not-exist" }),
      deps,
    );
    expect(unknownJob.status).toBe(404);

    const unknownCancel = await handleCancelAtlassianConnectorSyncJob(
      ctxFor("POST", { jobId: "job-does-not-exist" }),
      deps,
    );
    expect(unknownCancel.status).toBe(404);

    const bare: UiHandlerDeps = { ...deps, atlassianConnectorCredentials: undefined };
    const unconfigured = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: credential.authRef }, { spaceKeys: ["ENG"] }),
      bare,
    );
    expect(unconfigured.status).toBe(503);
  });

  it("refuses a second concurrent sync for the same pod (409) and a re-sync under a foreign credential", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slowPort: AtlassianHttpBodyPort = async (request) => {
      await gate;
      return createInMemoryConfluenceFixture({ baseUrl: BASE_URL, spaces: [fixtureSpace()] })(
        request,
      );
    };
    const { deps, credential } = depsFor(slowPort);
    const started = await startSync(deps, credential, { spaceKeys: ["ENG"] });
    const concurrent = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: credential.authRef }, { capsuleId: started.capsuleId }),
      deps,
    );
    expect(concurrent.status).toBe(409);
    release?.();
    await awaitTerminal(started.job.jobId);

    const custody = deps.atlassianConnectorCredentials?.custody;
    const foreign = custody?.create({
      provider: "confluence",
      displayName: "Second Wiki",
      baseUrl: BASE_URL,
      authScheme: "basic-api-token",
      accountEmail: SYNTHETIC_EMAIL,
      apiToken: SYNTHETIC_TOKEN,
    });
    expect(foreign).toBeDefined();
    if (foreign === undefined) return;
    const mismatch = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: foreign.authRef }, { capsuleId: started.capsuleId }),
      deps,
    );
    expect(mismatch.status).toBe(409);
  });

  it("rejects oversized and malformed request bodies, non-Confluence credentials, and hostile params", async () => {
    const port = createInMemoryConfluenceFixture({ baseUrl: BASE_URL, spaces: [fixtureSpace()] });
    const { deps, credential } = depsFor(port);

    const rawCtx = (raw: Buffer): RouteContext => {
      const req = Readable.from([raw]) as IncomingMessage;
      req.method = "POST";
      req.headers = { "content-type": "application/json", "x-keiko-csrf": "1" };
      return { ...ctxFor("POST", { authRef: credential.authRef }), req };
    };
    const oversized = await handleStartAtlassianConnectorSync(
      rawCtx(Buffer.alloc(20_000, 0x61)),
      deps,
    );
    expect(oversized.status).toBe(413);

    const broken = await handleStartAtlassianConnectorSync(
      rawCtx(Buffer.from("{not json", "utf8")),
      deps,
    );
    expect(broken.status).toBe(400);

    const arrayBody = await handleStartAtlassianConnectorSync(
      rawCtx(Buffer.from("[1,2]", "utf8")),
      deps,
    );
    expect(arrayBody.status).toBe(400);

    const capsuleWithScope = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: credential.authRef }, { capsuleId: "cap x", spaceKeys: undefined }),
      deps,
    );
    expect(capsuleWithScope.status).toBe(400);

    const custody = deps.atlassianConnectorCredentials?.custody;
    const jira = custody?.create({
      provider: "jira",
      displayName: "Team Jira",
      baseUrl: BASE_URL,
      authScheme: "basic-api-token",
      accountEmail: SYNTHETIC_EMAIL,
      apiToken: SYNTHETIC_TOKEN,
    });
    expect(jira).toBeDefined();
    if (jira === undefined) return;
    const wrongProvider = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: jira.authRef }, { spaceKeys: ["ENG"] }),
      deps,
    );
    expect(wrongProvider.status).toBe(400);

    const badPercentAuthRef = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef: "%zz" }, { spaceKeys: ["ENG"] }),
      deps,
    );
    expect(badPercentAuthRef.status).toBe(404);
    const badPercentJob = await handleGetAtlassianConnectorSyncJob(
      ctxFor("GET", { jobId: "%zz" }),
      deps,
    );
    expect(badPercentJob.status).toBe(404);

    const activityUnknown = await handleListAtlassianConnectorActivity(
      ctxFor("GET", { authRef: "atlassian-cred:AAAAAAAAAAAAAAAAAAAAAA" }),
      deps,
    );
    expect(activityUnknown.status).toBe(404);
    const activityUnconfigured = await handleListAtlassianConnectorActivity(
      ctxFor("GET", { authRef: credential.authRef }),
      { ...deps, atlassianConnectorCredentials: undefined },
    );
    expect(activityUnconfigured.status).toBe(503);
  });

  it("fails a run closed with one activity record when the sync machinery itself faults", async () => {
    const explodingPort: AtlassianHttpBodyPort = () => {
      throw new Error("defective transport adapter");
    };
    const { deps, credential } = depsFor(explodingPort);
    const diagnostics = { record: vi.fn() };
    const started = await startSync({ ...deps, diagnostics }, credential, { spaceKeys: ["ENG"] });
    const terminal = await awaitTerminal(started.job.jobId);
    expect(terminal.status).toBe("failed");
    if (terminal.status !== "failed") return;
    expect(terminal.failureReason).toBe("unavailable");
    const activity = atlassianSyncJobRegistry.listActivity(terminal.connectorId);
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({ outcome: "failed", reasonCode: "unavailable" });
    expect(JSON.stringify({ terminal, activity })).not.toContain("defective transport adapter");
    expect(diagnostics.record).toHaveBeenCalledOnce();
    expect(diagnostics.record).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: terminal.jobId,
        operation: "atlassian.sync-job",
        errorClass: "Error",
      }),
    );
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain(
      "defective transport adapter",
    );
  });
});

describe("Confluence sync — governed (agent-initiated) start correlation", () => {
  it("threads the request's own correlation id into an authority-denied governed start instead of minting one", async () => {
    // ADR-0173 D5 / g12: ctx.correlationId is minted at request entry (server.ts) and is already
    // in scope in handleStartAtlassianConnectorSync — the governed denial record must reuse it,
    // not a disconnected randomUUID(). An authority referencing a runId the server-side registry
    // never issued denies fast (authority-invalid) without needing a real envelope setup.
    const port = createInMemoryConfluenceFixture({ baseUrl: BASE_URL, spaces: [] });
    const { deps, credential } = depsFor(port);
    const ctx = {
      ...ctxFor(
        "POST",
        { authRef: credential.authRef },
        {
          spaceKeys: ["ENG"],
          authority: {
            runId: "unregistered-agent-run",
            envelopeDigest: "0".repeat(64),
            workspaceRoot: "/nonexistent/workspace",
          },
        },
      ),
      correlationId: "req-governed-thread-01",
    };

    const result = await handleStartAtlassianConnectorSync(ctx, deps);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      disposition: "denied",
      correlationId: "req-governed-thread-01",
    });
  });
});

it.each(["{", "[]"])(
  "reconstructs malformed sync metadata through the registered Activity Log",
  async (bodyText) => {
    const { deps, credential } = depsFor(() =>
      Promise.resolve({
        kind: "response",
        status: 200,
        bodyText,
        bodyBytes: bodyText.length,
        truncated: false,
      }),
    );
    const logs = createBufferedServerLogSink();
    const credentials = deps.atlassianConnectorCredentials;
    if (credentials === undefined) throw new Error("Missing fixture credentials");
    const started = await startSync(
      { ...deps, atlassianConnectorCredentials: { ...credentials, activityLog: logs } },
      credential,
      { spaceKeys: ["ENG"] },
    );
    const terminal = await awaitTerminal(started.job.jobId);
    expect(terminal).toMatchObject({ status: "failed", failureReason: "malformed-payload" });
    const events = logs.events.filter((event) => event.op === "atlassian.action.outcome");
    expect(events).toHaveLength(1);
    const event = events[0];
    if (event === undefined) throw new Error("Missing sync outcome");
    const line = formatActivityLogProofLine(event);
    expect(expectActivityLogProof("atlassian.action.outcome.line", line)).toMatchObject({
      actionType: "sync-space",
      outcome: "failed",
      failureReason: "malformed-payload",
    });
    expect(analyzeLogText(line).timelines).toHaveLength(1);
    expect(line).not.toContain(BASE_URL);
    expect(line).not.toContain(credential.authRef);
  },
);

it("retains a malformed item failure in the registered partial-sync outcome", async () => {
  const port = createInMemoryConfluenceFixture({
    baseUrl: BASE_URL,
    spaces: [
      {
        key: "ENG",
        id: "100",
        pages: [
          { pageId: "1", title: "Valid", storageBody: "<p>Valid page</p>" },
          { pageId: "2", title: "Invalid", storageBody: "<p>Invalid</p>", malformedBody: true },
        ],
      },
    ],
  });
  const { deps, credential } = depsFor(port);
  const logs = createBufferedServerLogSink();
  const credentials = deps.atlassianConnectorCredentials;
  if (credentials === undefined) throw new Error("Missing fixture credentials");
  const started = await startSync(
    { ...deps, atlassianConnectorCredentials: { ...credentials, activityLog: logs } },
    credential,
    { spaceKeys: ["ENG"] },
  );
  expect(await awaitTerminal(started.job.jobId)).toMatchObject({
    status: "partial",
    failureReasons: ["malformed-payload"],
  });
  const events = logs.events.filter((event) => event.op === "atlassian.action.outcome");
  expect(events).toHaveLength(1);
  const event = events[0];
  if (event === undefined) throw new Error("Missing partial outcome");
  const line = formatActivityLogProofLine(event);
  expect(expectActivityLogProof("atlassian.action.outcome.line", line)).toMatchObject({
    actionType: "sync-space",
    outcome: "partial",
    failureReason: "malformed-payload",
  });
  expect(analyzeLogText(line).timelines).toHaveLength(1);
});

// A synced pod has no folder on disk, so the interface offers its sync instead of Process now. It
// learns that, and the connection to sync over, from the pod's list entry and detail (FU-1223-04.75).
describe("Confluence sync — the connection a pod is synced over", () => {
  async function syncedPod(): Promise<{
    readonly deps: UiHandlerDeps;
    readonly credential: AtlassianCredentialMetadata;
    readonly capsuleId: string;
  }> {
    const pages = [{ pageId: "1", title: "Guide", storageBody: "<p>The pipeline runs.</p>" }];
    const { deps, credential } = depsFor(
      createInMemoryConfluenceFixture({
        baseUrl: BASE_URL,
        spaces: [{ key: "ENG", id: "100", pages }],
      }),
    );
    const { job, capsuleId } = await startSync(deps, credential, { spaceKeys: ["ENG"] });
    expect((await awaitTerminal(job.jobId)).status).toBe("succeeded");
    return { deps, credential, capsuleId };
  }

  function inStore(
    deps: UiHandlerDeps,
    work: (store: ReturnType<typeof openKnowledgeStoreForDeps>["store"]) => void,
  ): void {
    const opened = openKnowledgeStoreForDeps(deps);
    try {
      work(opened.store);
    } finally {
      opened.close();
    }
  }

  it("keeps the approved connector scope when the person clears its documents", async () => {
    const { deps, credential, capsuleId: id } = await syncedPod();
    const capsuleId = id as KnowledgeCapsuleId;
    const sourceId = connectorSourceIdFor(capsuleId);
    const removed = await handleDisconnectLocalKnowledgeCapsule(
      ctxFor("DELETE", { capsuleId }, { confirm: true }),
      deps,
    );
    expect(removed.status).toBe(200);
    inStore(deps, (store) => {
      expect(readConnectorSourceMetadata(store, capsuleId, sourceId)).toMatchObject({
        connectorId: connectorIdForAuthRef(credential.authRef),
        scopeKeys: ["ENG"],
      });
      expect(readConnectorItemFingerprints(store, capsuleId, sourceId).size).toBe(0);
      expect(getCapsule(store, capsuleId)?.lifecycleState).toBe("draft");
      expect(
        store._internal.db.prepare("SELECT id FROM vectors WHERE capsule_id = ?").all(capsuleId),
      ).toEqual([]);
    });
    const refill = await startSync(deps, credential, { capsuleId });
    expect((await awaitTerminal(refill.job.jobId)).status).toBe("succeeded");
  });

  it.each([false, true])(
    "reports the open model change with a working connection, page omitted: %s",
    async (pageOmitted) => {
      const { deps, credential, capsuleId: id } = await syncedPod();
      const capsuleId = id as KnowledgeCapsuleId;
      const config = gatewayConfig();
      const modelId = "text-embedding-3-large";
      const sourceId = connectorSourceIdFor(capsuleId);
      inStore(deps, (store) => {
        const current = getCapsule(store, capsuleId);
        if (current === undefined) throw new Error("Missing test pod");
        expect(readConnectorItemFingerprints(store, capsuleId, sourceId).size).toBe(1);
        startEmbeddingMigration(store, { ...current.embeddingModelIdentity, modelId }, [
          { capsuleId, choice: "reindex" },
        ]);
      });
      const credentials = deps.atlassianConnectorCredentials;
      if (credentials === undefined) throw new Error("Missing test credential port");
      const survivingScope = createInMemoryConfluenceFixture({
        baseUrl: BASE_URL,
        spaces: [{ key: "ENG", id: "100", pages: [] }],
      });
      const changed: UiHandlerDeps = {
        ...deps,
        atlassianConnectorCredentials: pageOmitted
          ? { ...credentials, httpBodyPortFactory: () => survivingScope }
          : credentials,
        config: {
          ...config,
          providers: config.providers.map((provider) => ({ ...provider, modelId })),
        },
      };
      const sync = await startSync(changed, credential, { capsuleId });
      expect(await awaitTerminal(sync.job.jobId)).toMatchObject({
        status: "partial",
        failureReasons: ["search-model-change-open"],
        progress: { indexedItems: 0 },
      });
      inStore(deps, (store) => {
        expect(readConnectorSourceMetadata(store, capsuleId, sourceId)?.lastFailureReason).toBe(
          "search-model-change-open",
        );
        expect(readConnectorItemFingerprints(store, capsuleId, sourceId).size).toBe(
          pageOmitted ? 0 : 1,
        );
        const documents = store._internal.db
          .prepare("SELECT id FROM documents WHERE capsule_id = ?")
          .all(capsuleId);
        expect(documents).toHaveLength(pageOmitted ? 0 : 1);
      });
    },
  );

  interface ShownPod {
    readonly lifecycleState?: string;
    readonly connectorAuthRef?: string;
  }

  /** The pod as its row reads it, after checking that its page names the same connection. */
  async function shown(deps: UiHandlerDeps, capsuleId: string): Promise<ShownPod | undefined> {
    const list = await handleListLocalKnowledgeCapsules(ctxFor("GET", {}), deps);
    const detail = await handleGetLocalKnowledgeCapsule(ctxFor("GET", { capsuleId }), deps);
    expect([list.status, detail.status]).toEqual([200, 200]);
    const [pod] = (list.body as { readonly capsules: readonly ShownPod[] }).capsules;
    expect((detail.body as ShownPod).connectorAuthRef).toBe(pod?.connectorAuthRef);
    return pod;
  }

  it("leads back out of the error a run over the missing folder ends in", async () => {
    const { deps, credential, capsuleId } = await syncedPod();
    // The state a dropped index leaves behind when the sync fetched nothing.
    inStore(deps, (store) => {
      store._internal.db.exec(
        "DELETE FROM vectors; DELETE FROM chunks; UPDATE documents SET status = 'pending'; " +
          "UPDATE capsules SET lifecycle_state = 'stale'",
      );
    });
    const before = await shown(deps, capsuleId);
    expect(before).toMatchObject({
      lifecycleState: "stale",
      connectorAuthRef: credential.authRef,
    });

    const run = await handleStartLocalKnowledgeCapsuleIndexing(
      ctxFor("POST", { capsuleId }, { confirm: true }),
      deps,
    );
    expect(run.status).toBe(202);
    await awaitDetachedCapsuleIndexing(capsuleId);
    expect((await shown(deps, capsuleId))?.lifecycleState).toBe("error");

    const authRef = before?.connectorAuthRef ?? "";
    const resync = await handleStartAtlassianConnectorSync(
      ctxFor("POST", { authRef }, { capsuleId }),
      deps,
    );
    expect((await awaitTerminal(startedJob(resync).job.jobId)).status).toBe("succeeded");
    expect((await shown(deps, capsuleId))?.lifecycleState).toBe("ready");
  });

  it("shows Start sync's connection even when the first successful sync has no items", async () => {
    const port = createInMemoryConfluenceFixture({
      baseUrl: BASE_URL,
      spaces: [{ key: "ENG", id: "100", pages: [] }],
    });
    const { deps, credential } = depsFor(port);
    const { capsuleId, job } = await startSync(deps, credential, { spaceKeys: ["ENG"] });
    expect((await awaitTerminal(job.jobId)).status).toBe("succeeded");
    expect(await shown(deps, capsuleId)).toMatchObject({
      lifecycleState: "draft",
      connectorAuthRef: credential.authRef,
    });
  });

  it("is not named for a pod that also holds a folder of the person", async () => {
    const { deps, capsuleId } = await syncedPod();
    inStore(deps, (store) => {
      addSourceToCapsule(store, capsuleId as KnowledgeCapsuleId, {
        id: "own-folder" as KnowledgeSourceId,
        displayName: "Own",
        tags: [],
        scope: { kind: "folder", rootPath: tmp, recursive: true },
      });
    });
    expect(await shown(deps, capsuleId)).not.toHaveProperty("connectorAuthRef");
  });

  it("is not named for a pod whose one source is a folder beside an unused sync scope", async () => {
    const { deps, capsuleId } = await syncedPod();
    inStore(deps, (store) => {
      store._internal.db.exec("UPDATE connector_sources SET source_id = 'never-attached'");
    });
    expect(await shown(deps, capsuleId)).not.toHaveProperty("connectorAuthRef");
  });

  it("keeps a pod with an unreadable sync scope in the list and on its page", async () => {
    const { deps, capsuleId } = await syncedPod();
    inStore(deps, (store) => {
      store._internal.db.exec("UPDATE connector_sources SET scope_keys_json = 'not json'");
    });
    expect(await shown(deps, capsuleId)).not.toHaveProperty("connectorAuthRef");
  });
});
