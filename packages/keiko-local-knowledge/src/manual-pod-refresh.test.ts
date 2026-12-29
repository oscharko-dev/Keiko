// Refresh regression suite for HTML Manual Knowledge Pods (Epic #1856, Issues #1891/#1892/#1894).
//
// Every test creates a real pod through `createHtmlManualPod`, then runs `refreshHtmlManualPod`
// against a mutated in-memory crawl to prove: scope preservation (no widening), added/changed/
// removed/unchanged classification, fail-closed behaviour on limits/cancellation/empty crawls, and
// that no raw content/path/origin ever leaks into the change summary or pod summary. It reuses the
// first-crawl fixtures + fetcher rather than re-testing crawl primitives.

import type {
  HtmlManualSource,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import { DEFAULT_DOCUMENTATION_MANUAL_SCOPE_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/html-manual-source";
import { sealedLocalPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { validateManualRefreshChangeSummary } from "@oscharko-dev/keiko-contracts/runtime/html-manual-refresh";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { capsuleCanAnswer } from "./capsule-answerability.js";
import { createCapsule, getCapsule, updateCapsuleDetails } from "./capsule-lifecycle.js";
import { createInMemoryManualFetcher, type InMemoryManualPage } from "./crawl/index.js";
import { listPersistedDocumentsForSource } from "./discovery/persist.js";
import { createHtmlManualPod, type CreateHtmlManualPodDeps } from "./manual-pod.js";
import { refreshHtmlManualPod, type RefreshHtmlManualPodDeps } from "./manual-pod-refresh.js";
import { readManualPageFingerprints } from "./manual-page-fingerprints.js";
import { readHtmlManualSourceMetadata } from "./manual-source-metadata.js";
import { waitUntilPodIsIdle } from "./indexing/active-runs.js";
import { countVectorsForDocument } from "./indexing/vector-persist.js";
import { createDefaultParserRegistry } from "./parsers/index.js";
import { addSourceToCapsule, updateSourceScopeInCapsule } from "./source-lifecycle.js";
import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "./_support.js";
import type { KnowledgeStore } from "./store.js";
import { scriptedAdapter } from "./testing.js";

const CAPSULE_ID = "cap-manual-1" as KnowledgeCapsuleId;
const SOURCE_ID = "src-manual-1" as KnowledgeSourceId;

const HOME = "https://docs.internal/";
const GUIDE = "https://docs.internal/guide.html";
const REFERENCE = "https://docs.internal/reference.html";
const EXTRA = "https://docs.internal/extra.html";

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

function manualPage(heading: string, links: readonly string[] = []): InMemoryManualPage {
  const anchors = links.map((href) => `<a href="${href}">${href}</a>`).join("");
  return {
    html: `<!doctype html><html><head><title>${heading}</title></head><body>
      <main><h1>${heading}</h1><p>${heading} content paragraph with enough words to chunk.</p>
      ${anchors}</main></body></html>`,
  };
}

function baseManual(): Map<string, InMemoryManualPage> {
  return new Map<string, InMemoryManualPage>([
    [HOME, manualPage("Home", ["guide.html", "reference.html"])],
    [GUIDE, manualPage("Guide", ["/"])],
    [REFERENCE, manualPage("Reference")],
  ]);
}

function confirmedMissingReference(pages = baseManual()): Partial<RefreshHtmlManualPodDeps> {
  const normal = createInMemoryManualFetcher(pages);
  return {
    fetcher: {
      fetchManualPage: (target, options) =>
        target.kind === "http" && target.url === REFERENCE
          ? Promise.resolve({ ok: false, reason: "fetch-failed", sourceRefusal: "not-found" })
          : normal.fetchManualPage(target, options),
    },
  };
}

function source(overrides: Partial<HtmlManualSource> = {}): HtmlManualSource {
  return {
    schemaVersion: "1",
    scope: { kind: "html-manual-http", origin: "https://docs.internal", pathPrefix: null },
    limits: DEFAULT_DOCUMENTATION_MANUAL_SCOPE_LIMITS,
    sourceFingerprint: "fp-docs-internal",
    proposedPodName: "Product Handbook",
    ...overrides,
  };
}

function createDeps(pages: Map<string, InMemoryManualPage>): CreateHtmlManualPodDeps {
  return {
    store,
    parserRegistry: createDefaultParserRegistry(),
    embeddingAdapter: scriptedAdapter({ identity: DEFAULT_EMBEDDING }),
    embeddingModelIdentity: DEFAULT_EMBEDDING,
    fetcher: createInMemoryManualFetcher(pages),
    capsuleId: CAPSULE_ID,
    sourceId: SOURCE_ID,
  };
}

function refreshDeps(
  pages: Map<string, InMemoryManualPage>,
  overrides: Partial<RefreshHtmlManualPodDeps> = {},
): RefreshHtmlManualPodDeps {
  return {
    store,
    parserRegistry: createDefaultParserRegistry(),
    embeddingAdapter: scriptedAdapter({ identity: DEFAULT_EMBEDDING }),
    fetcher: createInMemoryManualFetcher(pages),
    capsuleId: CAPSULE_ID,
    sourceId: SOURCE_ID,
    ...overrides,
  };
}

async function createBasePod(
  pages: Map<string, InMemoryManualPage> = baseManual(),
  src: HtmlManualSource = source(),
): Promise<void> {
  const result = await createHtmlManualPod(createDeps(pages), src);
  expect(result.summary.counts.documentCount).toBeGreaterThan(0);
}

describe("refreshHtmlManualPod", () => {
  it.each(["failed", "cancelled", "partial", "succeeded"] as const)(
    "records only indexed pages as current after a %s first pass",
    async (outcome) => {
      const controller = new AbortController();
      const deps = createDeps(baseManual());
      await createHtmlManualPod(
        {
          ...deps,
          signal: controller.signal,
          onIndexEvent: (event): void => {
            if (event.kind === "document-chunked" && outcome === "cancelled") controller.abort();
          },
          embeddingAdapter: {
            ...deps.embeddingAdapter,
            request: async (req): ReturnType<typeof deps.embeddingAdapter.request> =>
              outcome === "failed" || (outcome === "partial" && req.input.includes("Guide content"))
                ? { ok: false, kind: "invalid-response" }
                : deps.embeddingAdapter.request(req),
          },
        },
        source(),
      );
      const current = [...readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID).keys()];
      const expected = { failed: 0, cancelled: 0, partial: 2, succeeded: 3 };
      expect(current).toHaveLength(expected[outcome]);
      expect(current.includes("guide.html")).toBe(outcome === "succeeded");
    },
  );

  it("starts a refresh only after the pod's first pass has recorded its pages", async () => {
    const changed = baseManual();
    changed.set(GUIDE, manualPage("Guide revised", ["/"]));
    let pending: ReturnType<typeof refreshHtmlManualPod> | undefined;
    await createHtmlManualPod(
      {
        ...createDeps(baseManual()),
        onIndexEvent: (event): void => {
          if (event.kind === "job-started") pending = refreshHtmlManualPod(refreshDeps(changed));
        },
      },
      source(),
    );
    const refreshed = await pending;
    expect(refreshed?.changeSummary.counts).toMatchObject({ addedPages: 0, changedPages: 1 });
  });

  it("logs a refresh's wait under the caller's id", async () => {
    await createBasePod();
    const ids: (string | undefined)[] = [];
    await Promise.all([
      refreshHtmlManualPod(refreshDeps(baseManual())),
      refreshHtmlManualPod(
        refreshDeps(baseManual(), {
          correlationId: "manual-job-1",
          logSink: {
            write: (event): void => {
              if (event.op === "indexing.source.refresh-turn") ids.push(event.correlationId);
            },
          },
        }),
      ),
    ]);

    expect(ids).toStrictEqual(["manual-job-1", "manual-job-1"]);
  });

  it("keeps the newer crawl when an older refresh was still crawling", async () => {
    await createBasePod();
    const stale = baseManual();
    stale.set(GUIDE, manualPage("Stale guide", ["/"]));
    const current = baseManual();
    current.set(GUIDE, manualPage("Current guide", ["/"]));
    let report = (): void => undefined;
    const waiting = new Promise<void>((resolve) => {
      report = resolve;
    });
    const staleFetcher = createInMemoryManualFetcher(stale);
    let newer: ReturnType<typeof refreshHtmlManualPod> | undefined;

    await refreshHtmlManualPod(
      refreshDeps(stale, {
        idSource: () => "older-crawl",
        fetcher: {
          ...staleFetcher,
          fetchManualPage: async (...args): ReturnType<typeof staleFetcher.fetchManualPage> => {
            if (newer === undefined) {
              newer = refreshHtmlManualPod(
                refreshDeps(current, {
                  idSource: () => "newer-crawl",
                  logSink: {
                    write: (event): void => {
                      if (event.op === "indexing.source.refresh-turn") report();
                    },
                  },
                }),
              );
              await Promise.race([newer, waiting]);
            }
            return staleFetcher.fetchManualPage(...args);
          },
        },
      }),
    );
    await newer;

    expect(readHtmlManualSourceMetadata(store, CAPSULE_ID, SOURCE_ID)?.lastCrawlRunId).toBe(
      "newer-crawl",
    );
    const again = await refreshHtmlManualPod(refreshDeps(current));
    expect(again.changeSummary.outcome).toBe("unchanged");
  });

  it("reports an unchanged manual as unchanged and preserves the ready pod", async () => {
    await createBasePod();
    const result = await refreshHtmlManualPod(refreshDeps(baseManual()));

    expect(result.changeSummary.outcome).toBe("unchanged");
    expect(result.changeSummary.counts.unchangedPages).toBe(3);
    expect(result.changeSummary.counts.addedPages).toBe(0);
    expect(result.changeSummary.counts.changedPages).toBe(0);
    expect(result.changeSummary.counts.removedPages).toBe(0);
    expect(result.changeSummary.reasonCodes).toStrictEqual(["scope-preserved"]);
    expect(result.summary.readiness).toBe("ready");
    expect(result.summary.counts.documentCount).toBe(3);
    expect(validateManualRefreshChangeSummary(result.changeSummary).ok).toBe(true);
  });

  it("classifies a changed page and re-indexes it", async () => {
    await createBasePod();
    const mutated = baseManual();
    mutated.set(GUIDE, manualPage("Guide Revised Second Edition", ["/"]));
    // Whether the pod answers meanwhile depends on the model a question is asked with.
    const searchModel = vi.fn(() => ({ modelId: "another", provider: "p" }));
    const answered: boolean[] = [];

    const result = await refreshHtmlManualPod(
      refreshDeps(mutated, {
        searchModel,
        onIndexEvent: (event) => {
          const pod = getCapsule(store, CAPSULE_ID);
          if (pod === undefined || event.kind !== "document-discovered") return;
          answered.push(capsuleCanAnswer(store, pod));
        },
      }),
    );
    expect(searchModel).toHaveBeenCalled();
    expect(new Set(answered)).toEqual(new Set([false]));

    expect(result.changeSummary.counts.changedPages).toBe(1);
    expect(result.changeSummary.counts.addedPages).toBe(0);
    expect(result.changeSummary.counts.removedPages).toBe(0);
    expect(result.changeSummary.outcome).toBe("updated");
    expect(result.changeSummary.reasonCodes).toContain("pages-changed");
    expect(result.summary.counts.documentCount).toBe(3);
    // The redacted change summary is surfaced through the pod summary for UI diagnostics (#1893).
    expect(result.summary.manualRefresh?.outcome).toBe("updated");
    expect(result.summary.manualRefresh?.counts.changedPages).toBe(1);
  });

  it("classifies a newly reachable page as added", async () => {
    // Home already links extra.html, but extra.html only becomes reachable at refresh time — so the
    // home page bytes are unchanged and only the new page is added.
    const withDanglingLink = baseManual();
    withDanglingLink.set(HOME, manualPage("Home", ["guide.html", "reference.html", "extra.html"]));
    await createBasePod(withDanglingLink);

    const withExtra = new Map(withDanglingLink);
    withExtra.set(EXTRA, manualPage("Extra"));
    const result = await refreshHtmlManualPod(refreshDeps(withExtra));

    expect(result.changeSummary.counts.addedPages).toBe(1);
    expect(result.changeSummary.counts.changedPages).toBe(0);
    expect(result.changeSummary.outcome).toBe("updated");
    expect(result.changeSummary.reasonCodes).toContain("pages-added");
    expect(result.summary.counts.documentCount).toBe(4);
  });

  it.each(["transport", "limit"] as const)(
    "retains an unavailable page and pages only reachable through it after a %s interruption",
    async (interruption) => {
      const pages = baseManual();
      pages.set(GUIDE, manualPage("Guide", ["extra.html"]));
      pages.set(EXTRA, manualPage("Extra"));
      await createBasePod(pages);
      const original = readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID);
      const healthy = createInMemoryManualFetcher(pages);
      const failed = await refreshHtmlManualPod(
        refreshDeps(pages, {
          fetcher: {
            fetchManualPage: (target, options) => {
              if (target.kind !== "http" || target.url !== GUIDE)
                return healthy.fetchManualPage(target, options);
              return interruption === "transport"
                ? Promise.resolve({ ok: false, reason: "fetch-failed" })
                : Promise.resolve({
                    ok: true,
                    bytes: new Uint8Array(1),
                    contentType: "text/html",
                    truncated: true,
                  });
            },
          },
        }),
      );
      expect(failed.changeSummary.counts.removedPages).toBe(0);
      expect(failed.changeSummary).toMatchObject({
        outcome: "partial",
        removalDetection: "partial",
      });
      expect(failed.summary.counts.documentCount).toBe(4);
      expect(readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID)).toEqual(original);

      pages.set(GUIDE, manualPage("Revised guide", ["extra.html"]));
      const restored = await refreshHtmlManualPod(refreshDeps(pages));
      expect(restored.changeSummary.counts).toMatchObject({ addedPages: 0, changedPages: 1 });
    },
  );

  it.each(["access-denied", "not-found"] as const)(
    "withdraws the only reachable page when the source reports %s",
    async (sourceRefusal) => {
      await createBasePod();
      const pages = baseManual();
      const denied = await refreshHtmlManualPod(
        refreshDeps(pages, {
          fetcher: {
            fetchManualPage: () =>
              Promise.resolve({ ok: false, reason: "fetch-failed", sourceRefusal }),
          },
        }),
      );
      expect(denied.applied).toBe(false);
      expect(denied.changeSummary).toMatchObject({
        counts: { removedPages: 1 },
        removalDetection: "partial",
      });
      expect(
        listPersistedDocumentsForSource(store._internal.db, CAPSULE_ID, SOURCE_ID).map(
          (document) => document.document_path,
        ),
      ).not.toContain("index.html");
      expect(readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID).has("index.html")).toBe(
        false,
      );
    },
  );

  it("classifies and prunes a page that is no longer reachable", async () => {
    await createBasePod();
    // Home still links reference.html; the fetcher confirms that the page is gone.
    const result = await refreshHtmlManualPod(
      refreshDeps(baseManual(), confirmedMissingReference()),
    );

    expect(result.changeSummary.counts.removedPages).toBe(1);
    expect(result.changeSummary.removalDetection).toBe("evaluated");
    expect(result.changeSummary.outcome).toBe("updated");
    expect(result.changeSummary.reasonCodes).toContain("pages-removed");
    // The pruned page is gone from the index and its fingerprint baseline.
    expect(result.summary.counts.documentCount).toBe(2);
    const fingerprints = readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect(fingerprints.has("reference.html")).toBe(false);
  });

  it("counts a confirmed removal without a fingerprint when the other pages apply", async () => {
    await createBasePod();
    store._internal.db
      .prepare(
        "DELETE FROM html_manual_page_fingerprints WHERE capsule_id = ? AND relative_path = ?",
      )
      .run(CAPSULE_ID, "reference.html");
    const result = await refreshHtmlManualPod(
      refreshDeps(baseManual(), confirmedMissingReference()),
    );

    expect(result.applied).toBe(true);
    expect(result.changeSummary.counts.removedPages).toBe(1);
    expect(result.summary.counts.documentCount).toBe(2);
  });

  it("has recorded its pages before the next writer gets the pod", async () => {
    await createBasePod();
    const pages = baseManual();
    pages.set(HOME, manualPage("Home", ["guide.html"]));
    const hasReference = (): boolean =>
      readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID).has("reference.html");
    let beforeRelease: boolean | undefined;
    let seen: Promise<boolean> | undefined;

    await refreshHtmlManualPod(
      refreshDeps(pages, {
        onIndexEvent: (event): void => {
          if (event.kind !== "job-started") return;
          beforeRelease = hasReference();
          seen ??= waitUntilPodIsIdle(CAPSULE_ID, undefined).then(hasReference);
        },
      }),
    );

    expect(beforeRelease).toBe(true);
    expect(await seen).toBe(false);
  });

  it("counts a confirmed removal even when a previous run discarded the fingerprint", async () => {
    const pages = new Map([[HOME, manualPage("Home")]]);
    await createBasePod(pages);
    store._internal.db
      .prepare("DELETE FROM html_manual_page_fingerprints WHERE capsule_id = ? AND source_id = ?")
      .run(CAPSULE_ID, SOURCE_ID);
    const result = await refreshHtmlManualPod(
      refreshDeps(pages, {
        fetcher: {
          fetchManualPage: () =>
            Promise.resolve({ ok: false, reason: "fetch-failed", sourceRefusal: "not-found" }),
        },
      }),
    );
    expect(result.changeSummary).toMatchObject({
      counts: { removedPages: 1 },
      removalDetection: "partial",
    });
    expect(getCapsule(store, CAPSULE_ID)?.lifecycleState).toBe("stale");
    expect(result.summary.counts.documentCount).toBe(0);
  });

  it("fails closed on a limit-reached crawl, leaving the previous pod untouched", async () => {
    // Persisted approved limit is maxPages=1, so both the create and the refresh crawls truncate.
    await createBasePod(baseManual(), source({ limits: { ...source().limits, maxPages: 1 } }));
    const before = readHtmlManualSourceMetadata(store, CAPSULE_ID, SOURCE_ID);
    expect(before?.limits?.maxPages).toBe(1);

    const result = await refreshHtmlManualPod(refreshDeps(baseManual()));

    expect(result.crawl.status).toBe("limit-reached");
    expect(result.indexing).toBeUndefined();
    expect(result.changeSummary.outcome).toBe("partial");
    expect(result.changeSummary.removalDetection).toBe("not-evaluated-page-limit");
    expect(result.changeSummary.reasonCodes).toContain("scope-limit-reached");
    expect(result.changeSummary.counts.removedPages).toBe(0);
    // The prior single-page pod is left fully intact (no scope mutation, no pruning).
    expect(result.summary.counts.documentCount).toBe(1);
  });

  it("fails closed on refresh when the pod policy denies external embeddings (#1920)", async () => {
    // Regression for Epic #1819/#1920: the refresh lifecycle reuses `runIndexingJob`'s
    // model-use-policy preflight (orchestrator.ts) unconditionally, so a pod sealed AFTER
    // creation must still block re-indexing on refresh rather than silently re-embedding.
    await createBasePod();
    updateCapsuleDetails(store, CAPSULE_ID, { modelUsePolicy: sealedLocalPodModelUsePolicy() });
    const mutated = baseManual();
    mutated.set(GUIDE, manualPage("Guide Revised Under Seal", ["/"]));

    const result = await refreshHtmlManualPod(refreshDeps(mutated));

    expect(result.indexing?.status).toBe("failed");
    expect(result.indexing?.lastError).toMatchObject({ code: "POLICY_DENIED" });
    expect(result.progress.phase).toBe("degraded");
    expect(result.progress.remediations.map((entry) => entry.reason)).toContain("POLICY_DENIED");
    // The seal blocks re-indexing only — the prior ready pod (3 documents, real vectors) is left
    // fully intact rather than being wiped or partially overwritten.
    expect(result.summary.counts.documentCount).toBe(3);
    expect(result.summary.counts.vectorCount).toBeGreaterThan(0);
  });

  it("does not widen scope: cross-origin links are denied even when the fetcher serves them", async () => {
    await createBasePod();
    const hostile = baseManual();
    hostile.set(
      HOME,
      manualPage("Home", ["guide.html", "reference.html", "https://evil.example/x"]),
    );
    hostile.set("https://evil.example/x", manualPage("Evil"));

    const result = await refreshHtmlManualPod(refreshDeps(hostile));

    expect(result.changeSummary.counts.deniedLinks).toBeGreaterThan(0);
    expect(result.changeSummary.reasonCodes).toContain("links-denied");
    expect(result.changeSummary.reasonCodes).toContain("scope-preserved");
    // The evil origin was never crawled or indexed.
    const fingerprints = readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID);
    for (const path of fingerprints.keys()) {
      expect(path).not.toContain("evil.example");
    }
  });

  it("leaves the previous pod usable when the crawl is cancelled", async () => {
    await createBasePod();
    const controller = new AbortController();
    controller.abort();

    const result = await refreshHtmlManualPod(
      refreshDeps(baseManual(), { signal: controller.signal }),
    );

    expect(result.crawl.status).toBe("cancelled");
    expect(result.indexing).toBeUndefined();
    expect(result.changeSummary.outcome).toBe("cancelled");
    expect(result.summary.counts.documentCount).toBe(3);
  });

  it.each(["failed", "cancelled"] as const)(
    "reports only confirmed withdrawals when indexing is %s before publication",
    async (status) => {
      await createBasePod();
      const pages = baseManual();
      pages.set(HOME, manualPage("Home", ["reference.html", "extra.html"]));
      pages.set(EXTRA, manualPage("Extra"));
      const controller = new AbortController();
      const adapter = scriptedAdapter({ identity: DEFAULT_EMBEDDING });
      const result = await refreshHtmlManualPod(
        refreshDeps(pages, {
          ...confirmedMissingReference(pages),
          signal: controller.signal,
          onIndexEvent: (event): void => {
            if (event.kind === "document-chunked" && status === "cancelled") controller.abort();
          },
          embeddingAdapter: {
            ...adapter,
            request: async (req): ReturnType<typeof adapter.request> =>
              status === "failed"
                ? { ok: false, kind: "invalid-response" }
                : adapter.request(req),
          },
        }),
      );
      expect(result.indexing?.status).toBe(status);
      expect(result.changeSummary.outcome).toBe(status);
      expect(result.changeSummary.counts).toMatchObject({
        addedPages: 0,
        changedPages: 0,
        removedPages: 1,
        movedPages: 0,
      });
      expect(result.changeSummary.reasonCodes).toContain("pages-removed");
      expect(result.changeSummary.reasonCodes).not.toContain("pages-changed");
      expect(result.summary.manualRefresh).toMatchObject(result.changeSummary);
      const current = readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID);
      expect(current.has("guide.html")).toBe(true);
      expect(current.has("reference.html")).toBe(false);
      expect(current.has("extra.html")).toBe(false);
    },
  );

  it("leaves the previous pod usable when the refresh crawl is empty", async () => {
    await createBasePod();
    const result = await refreshHtmlManualPod(refreshDeps(new Map()));

    expect(result.crawl.status).toBe("empty");
    expect(result.changeSummary.outcome).toBe("failed");
    expect(result.changeSummary.reasonCodes).toContain("crawl-empty");
    // The prior 3-page pod is preserved rather than wiped to empty.
    expect(result.summary.counts.documentCount).toBe(3);
  });

  it("fails closed when the refresh indexing run itself fails: prior documents are kept and the intact index stays retrievable", async () => {
    // Regression for #1894 finding "refresh-indexing-failure-degrades-capsule-readiness-untested",
    // RELOCATED by the deliberate 2026-08 decision the original pin reserved this exact question
    // for. The old behaviour downgraded the WHOLE capsule to "error" on any failed refresh — and
    // grounded surfaces hard-refuse "error" capsules, so a transient gateway blip during a
    // single-source refresh took a fully intact, previously-ready corpus out of retrieval
    // (adversarially verified field risk). Terminal capsule state now reflects INDEX USABILITY:
    // the failed refresh stays loud in indexing.status / changeSummary / job history, while the
    // untouched prior documents remain "ready" and retrievable. "error" is reserved for an index
    // that cannot be trusted or used (identity violation, or no persisted vectors at all).
    await createBasePod();
    const failingAdapter = scriptedAdapter({
      identity: DEFAULT_EMBEDDING,
      responder: () => ({ ok: false, kind: "transport" }),
    });

    const result = await refreshHtmlManualPod(
      refreshDeps(baseManual(), { embeddingAdapter: failingAdapter }),
    );

    // The crawl itself is unaffected by the embedding adapter — only indexing fails.
    expect(result.crawl.status).toBe("completed");
    expect(result.indexing?.status).toBe("failed");
    expect(result.changeSummary.outcome).toBe("failed");
    expect(result.changeSummary.reasonCodes).toContain("index-failed");
    // No page-level failures are attributed — the adapter failed the embedding preflight before any
    // document was processed, distinct from a partial per-document failure.
    expect(result.changeSummary.counts.failedPages).toBe(0);
    // The prior 3-page pod's data is preserved — a failed refresh never wipes or overwrites it.
    expect(result.summary.counts.documentCount).toBe(3);
    // The intact prior index stays usable: the run failed, the capsule did not.
    expect(result.summary.readiness).toBe("ready");
  });

  it("does not advance the fingerprint baseline for a page whose re-embed fails, even when another page in the same refresh succeeds", async () => {
    // Regression for #1894 finding "refresh-indexing-failure-destroys-prior-good-state": a
    // per-document embedding failure during refresh deletes that document's existing vectors before
    // the re-embed is attempted (indexing/orchestrator.ts `applyIncrementalFastPath`), and
    // `IndexingResult.status` only reports "failed" when EVERY document in the run failed — so a run
    // where another page succeeds still reports "succeeded", masking the failure. Left unguarded,
    // `applyRefresh` would advance the persisted fingerprint baseline for the failed page's NEW
    // content anyway, so a later refresh would see it as "unchanged" and never retry re-embedding it —
    // permanently hiding a page that lost its vectors behind an apparently caught-up, healthy refresh.
    await createBasePod();
    const mutated = baseManual();
    mutated.set(GUIDE, manualPage("Guide ZZZMARKERZZZ Revision", ["/"]));
    mutated.set(REFERENCE, manualPage("Reference Revised"));

    const failingAdapter = failMarkedPage();
    const result = await refreshHtmlManualPod(
      refreshDeps(mutated, { embeddingAdapter: failingAdapter }),
    );

    // The masking case: Reference's re-embed processed cleanly, so the overall job status is
    // "succeeded" even though Guide's re-embed failed.
    expect(result.indexing?.status).toBe("succeeded");
    expect(result.indexing?.failedDocuments).toBeGreaterThan(0);
    expect(result.changeSummary.outcome).toBe("partial");
    expect(result.changeSummary.counts.failedPages).toBeGreaterThan(0);
    expect(result.changeSummary.counts).toMatchObject({ changedPages: 1, removedPages: 0 });

    // The regression: guide.html's fingerprint baseline must NOT be advanced to the new (failed,
    // unindexed) content -- otherwise a later refresh would treat it as already caught up.
    const fingerprints = readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect(fingerprints.has("guide.html")).toBe(false);
    // Reference's own successful re-embed still commits its baseline normally.
    expect(fingerprints.has("reference.html")).toBe(true);

    // Prove it actually gets retried: refreshing again with a fully working adapter re-embeds
    // guide.html rather than silently treating it as already caught up.
    const retry = await refreshHtmlManualPod(refreshDeps(mutated));
    expect(retry.indexing?.status).toBe("succeeded");
    expect(retry.indexing?.failedDocuments).toBe(0);
    expect(retry.changeSummary.outcome).not.toBe("unchanged");
    const fingerprintsAfterRetry = readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect(fingerprintsAfterRetry.has("guide.html")).toBe(true);
  });

  function failMarkedPage(): ReturnType<typeof scriptedAdapter> {
    return scriptedAdapter({
      identity: DEFAULT_EMBEDDING,
      responder: (request) =>
        request.input.includes("ZZZMARKERZZZ")
          ? { ok: false, kind: "unsupported-model" }
          : {
              ok: true,
              value: {
                vector: new Float32Array(DEFAULT_EMBEDDING.vectorDimensions).fill(0.1),
                modelId: DEFAULT_EMBEDDING.modelId,
              },
            },
    });
  }

  it("counts a confirmed deletion once when another page fails to re-embed", async () => {
    await createBasePod();
    const pages = baseManual();
    pages.set(GUIDE, manualPage("Guide ZZZMARKERZZZ Revision", ["/"]));
    const result = await refreshHtmlManualPod(
      refreshDeps(pages, {
        ...confirmedMissingReference(pages),
        embeddingAdapter: failMarkedPage(),
      }),
    );
    expect(result.indexing).toMatchObject({ status: "succeeded", failedDocuments: 1 });
    expect(result.changeSummary.removalDetection).toBe("partial");
    expect(result.changeSummary.counts.removedPages).toBe(1);
    const retained = readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect(retained.has("reference.html")).toBe(false);

    const retry = await refreshHtmlManualPod(refreshDeps(pages, confirmedMissingReference(pages)));
    expect(retry.changeSummary.counts.removedPages).toBe(0);
  });

  it("does not prune a page that disappeared upstream when another page in the same refresh fails to re-embed", async () => {
    // Regression for the post-merge epic-integration finding
    // "refresh-partial-failure-destroys-content-behind-misleading-guidance" (compound-failure half).
    // A crawl cannot tell a page that is gone from one it could not fetch, so Reference must survive
    // a refresh in which Guide fails to re-embed (`retainUndiscoveredOnFailure`).
    await createBasePod();
    const mutated = baseManual();
    mutated.set(GUIDE, manualPage("Guide ZZZMARKERZZZ Revision", ["/"]));
    mutated.set(HOME, manualPage("Home", ["guide.html"]));
    mutated.delete(REFERENCE);

    const failingAdapter = failMarkedPage();
    const result = await refreshHtmlManualPod(
      refreshDeps(mutated, { embeddingAdapter: failingAdapter }),
    );
    expect(result.indexing?.failedDocuments).toBeGreaterThan(0);

    const documents = listPersistedDocumentsForSource(store._internal.db, CAPSULE_ID, SOURCE_ID);
    const referenceDoc = documents.find((doc) => doc.document_path.includes("reference"));
    expect(referenceDoc).toBeDefined();
    expect(result.indexing?.status).toBe("succeeded");
    expect(result.changeSummary.removalDetection).toBe("partial");
    expect(result.changeSummary.counts).toMatchObject({ removedPages: 0, movedPages: 0 });
    const retained = readManualPageFingerprints(store, CAPSULE_ID, SOURCE_ID);
    expect(retained.has("reference.html")).toBe(true);
    const retry = await refreshHtmlManualPod(refreshDeps(mutated));
    expect(retry.changeSummary.counts.removedPages).toBe(1);
  });

  it("keeps a changed page's previous vectors when its own re-embed fails", async () => {
    // Regression for a Critical finding (see docs/local-knowledge/html-manual-refresh-lifecycle-
    // ledger.md "Resolved post-audit: indexing-phase failure does not erase a changed page's
    // vectors"): the shared indexing orchestrator used to delete a changed page's previous
    // chunks/vectors (real re-extraction cascade-deletes parsed_units -> chunks -> vectors; a
    // force/stale re-chunk deletes chunks -> vectors directly) before attempting its re-embed, so a
    // per-page embed failure left the page with zero vectors instead of its previous (good) ones.
    // `indexing/orchestrator.ts` now snapshots a document's dependent rows before touching them and
    // restores that snapshot when the same document's re-processing fails this run, so the page
    // stays retrievable on its last known-good content until a future refresh succeeds.
    await createBasePod();
    const before = listPersistedDocumentsForSource(store._internal.db, CAPSULE_ID, SOURCE_ID);
    const guideDocBefore = before.find((doc) => doc.document_path.includes("guide"));
    if (guideDocBefore === undefined) throw new Error("guide document was not indexed");
    const vectorsBefore = countVectorsForDocument(
      store._internal.db,
      CAPSULE_ID,
      guideDocBefore.id,
    );
    expect(vectorsBefore).toBeGreaterThan(0);

    const mutated = baseManual();
    mutated.set(GUIDE, manualPage("Guide ZZZMARKERZZZ Revision", ["/"]));
    const failingAdapter = failMarkedPage();
    await refreshHtmlManualPod(refreshDeps(mutated, { embeddingAdapter: failingAdapter }));

    const after = listPersistedDocumentsForSource(store._internal.db, CAPSULE_ID, SOURCE_ID);
    const guideDocAfter = after.find((doc) => doc.document_path.includes("guide"));
    if (guideDocAfter === undefined) throw new Error("guide document was not indexed");
    const vectorsAfter = countVectorsForDocument(store._internal.db, CAPSULE_ID, guideDocAfter.id);
    // Fixed: the page's previous (good) vectors survive a failed re-embed rather than being wiped.
    expect(vectorsAfter).toBeGreaterThan(0);
  });

  it("persists the redacted change summary and crawl-run id for later diagnostics", async () => {
    await createBasePod();
    const mutated = baseManual();
    mutated.set(GUIDE, manualPage("Guide Rewritten", ["/"]));
    await refreshHtmlManualPod(refreshDeps(mutated));

    const metadata = readHtmlManualSourceMetadata(store, CAPSULE_ID, SOURCE_ID);
    expect(metadata?.lastRefreshedAt).toBeGreaterThan(0);
    expect(metadata?.lastCrawlRunId).toBeTruthy();
    const persisted = JSON.parse(metadata?.lastChangeSummaryJson ?? "{}") as unknown;
    expect(validateManualRefreshChangeSummary(persisted).ok).toBe(true);
  });

  it("does not leak raw content, private paths, or the origin into refresh diagnostics", async () => {
    await createBasePod();
    const mutated = baseManual();
    mutated.set(GUIDE, manualPage("Guide Confidential Revision", ["/"]));
    const result = await refreshHtmlManualPod(refreshDeps(mutated));

    for (const serialized of [
      JSON.stringify(result.changeSummary),
      JSON.stringify(result.summary),
      JSON.stringify(result.progress),
    ]) {
      expect(serialized).not.toContain("keiko-html-manual");
      expect(serialized).not.toContain("https://docs.internal");
      expect(serialized).not.toContain("content paragraph");
      expect(serialized).not.toContain("Confidential");
    }
  });

  it("throws for a source that is not an approved HTML manual", async () => {
    const other = "cap-folder-1" as KnowledgeCapsuleId;
    const folderSource = "src-folder-1" as KnowledgeSourceId;
    createCapsule(
      store,
      sampleCapsuleInput({ id: other, embeddingModelIdentity: DEFAULT_EMBEDDING }),
    );
    addSourceToCapsule(store, other, {
      id: folderSource,
      displayName: "Folder",
      tags: [],
      scope: { kind: "folder", rootPath: "/srv/docs", recursive: true },
    });

    await expect(
      refreshHtmlManualPod(refreshDeps(baseManual(), { capsuleId: other, sourceId: folderSource })),
    ).rejects.toThrow(/no approved HTML manual source/u);
  });

  // Regression for #1894 finding "resolve-refresh-source-guards-partially-tested": the test above only
  // exercises the `metadata === undefined` guard. `resolveRefreshSource` / `reconstructHtmlManualSource`
  // (manual-pod-refresh.ts) have three independent fail-closed throw sites; the two below were previously
  // exercised by no test anywhere in the file.

  it("throws when persisted manual metadata exists but the attached source scope is no longer a crawled HTML manual", async () => {
    await createBasePod();
    // Simulate a stale/orphaned metadata row: the html_manual_sources row for (capsuleId, sourceId) is
    // still present, but the attached KnowledgeSource itself has since been rebound to a non-"files"
    // scope (e.g. a future code path that persists metadata before attaching the files-scoped source).
    updateSourceScopeInCapsule(store, CAPSULE_ID, SOURCE_ID, {
      kind: "folder",
      rootPath: "/srv/docs",
      recursive: true,
    });

    await expect(refreshHtmlManualPod(refreshDeps(baseManual()))).rejects.toThrow(
      /manual source is not a crawled HTML manual/u,
    );
  });

  it("throws when the persisted manual scope is incomplete (legacy row missing its origin)", async () => {
    await createBasePod();
    // Simulate a corrupted/legacy persisted row that reconstructScope cannot turn into a crawl scope.
    store._internal.db
      .prepare(
        "UPDATE html_manual_sources SET origin = NULL WHERE capsule_id = :c AND source_id = :s",
      )
      .run({ c: CAPSULE_ID, s: SOURCE_ID });

    await expect(refreshHtmlManualPod(refreshDeps(baseManual()))).rejects.toThrow(
      /persisted manual scope is incomplete/u,
    );
  });

  it("throws when the persisted manual scope version is newer than this refresh code supports", async () => {
    await createBasePod();
    store._internal.db
      .prepare(
        "UPDATE html_manual_sources SET source_scope_version = 2 WHERE capsule_id = :c AND source_id = :s",
      )
      .run({ c: CAPSULE_ID, s: SOURCE_ID });

    await expect(refreshHtmlManualPod(refreshDeps(baseManual()))).rejects.toThrow(
      /manual source scope version is unsupported/u,
    );
  });

  it("throws when the persisted manual source fails re-validation", async () => {
    await createBasePod();
    // A reconstructible scope that nonetheless fails validateHtmlManualSource (empty fingerprint).
    store._internal.db
      .prepare(
        "UPDATE html_manual_sources SET source_fingerprint = '' WHERE capsule_id = :c AND source_id = :s",
      )
      .run({ c: CAPSULE_ID, s: SOURCE_ID });

    await expect(refreshHtmlManualPod(refreshDeps(baseManual()))).rejects.toThrow(
      /persisted manual source is invalid/u,
    );
  });
});
