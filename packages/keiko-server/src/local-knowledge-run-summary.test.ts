import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DocumentId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  createCapsule,
  openKnowledgeStore,
  upsertExtractionCheckpoint,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import { localKnowledgeIndexingRegistry } from "./local-knowledge-indexing-registry.js";
import { recoverAbandonedIndexingJobs } from "./local-knowledge-store-open.js";
import { capsuleRunSummaries, latestRunErrorCode } from "./local-knowledge-run-summary.js";

let tmp: string;
let store: KnowledgeStore;
const a = "pod-a" as KnowledgeCapsuleId;
const b = "pod-b" as KnowledgeCapsuleId;
const empty = "pod-empty" as KnowledgeCapsuleId;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "keiko-run-summary-"));
  store = openKnowledgeStore({ dbPath: join(tmp, "scope.sqlite") });
  for (const id of [a, b, empty]) seed(id);
});

afterEach(() => {
  localKnowledgeIndexingRegistry.reset();
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

function seed(capId: KnowledgeCapsuleId): void {
  createCapsule(store, {
    id: capId,
    displayName: String(capId),
    tags: ["docs"],
    retrievalEffort: "default",
    outputMode: "snippets",
    answerGroundingPolicy: "require-citations",
    modelUsePolicy: standardPodModelUsePolicy(),
    embeddingModelIdentity: {
      provider: "openai",
      modelId: "text-embedding-3-small",
      vectorDimensions: 1536,
      vectorMetric: "cosine",
    },
    lifecycleState: "ready",
    storageReference: `capsules/${capId}`,
  });
}

const INSERT_JOB =
  "INSERT INTO indexing_jobs (id, capsule_id, source_ids_json, started_at, finished_at, status, total_documents, processed_documents, failed_documents, skipped_documents, last_error_code, last_error_message, resume_token, cancellation_requested) VALUES (:id, :c, '[\"src-1\"]', :started, :finished, :status, 5, 4, 1, 0, :code, :message, :token, 0)";

function job(c: KnowledgeCapsuleId, id: string, status = "running", token = "doc#1"): void {
  store._internal.db.prepare(INSERT_JOB).run({
    c,
    id,
    status,
    started: 4,
    finished: status === "running" ? null : 8,
    token,
    code: status === "failed" ? "READ_FAILED" : null,
    message: "private details",
  });
}

function progress(capId: KnowledgeCapsuleId, id: string, phase: "embedding" | "embedded"): void {
  upsertExtractionCheckpoint(store._internal.db, {
    capsuleId: capId,
    documentId: id as DocumentId,
    jobId: "job-active",
    strategy: "progressive-pdf",
    phase,
    pageCursor: 1240,
    sectionCursor: 0,
    objectCursor: 0,
    extractedTextBytes: 10,
    chunkCursor: 18_400,
    embeddedChunkCursor: 11_420,
    retryCount: 0,
    coverage: "complete",
    fingerprint: {
      sourceContentHash: "h",
      parserVersion: "p",
      policyFingerprint: "f",
      chunkingStrategyVersion: "c",
      embeddingIdentity: {
        provider: "p",
        modelId: "m",
        vectorDimensions: 3,
        vectorMetric: "cosine",
      },
    },
    terminalDiagnostics: [],
    totalPages: 1240,
    createdAt: 1,
    updatedAt: 5,
  });
}

it("reports only a live, slow search request of the same job, and clears it on settlement", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  try {
    job(a, "live");
    job(b, "interrupted");
    const runs = localKnowledgeIndexingRegistry;
    runs.start(a);
    runs.attachJobId(a, "live");
    const waiting = (): number | undefined => capsuleRunSummaries(store).get(a)?.searchModelWaitMs;
    clock.mockReturnValue(100_000);
    expect(waiting()).toBeUndefined();
    await runs.duringEmbedding(a, async () => {
      clock.mockReturnValue(109_999);
      expect(waiting()).toBeUndefined();
      clock.mockReturnValue(110_000);
      expect(waiting()).toBe(10_000);
      expect(capsuleRunSummaries(store).get(b)?.searchModelWaitMs).toBeUndefined();
      await runs.duringEmbedding(a, () => Promise.resolve());
      expect(waiting()).toBe(10_000);
      runs.cancel(a);
      expect(waiting()).toBeUndefined();
    });
    runs.complete(a);
    runs.start(a);
    runs.attachJobId(a, "live");
    await expect(
      runs.duringEmbedding(a, () => {
        clock.mockReturnValue(130_000);
        expect(waiting()).toBe(20_000);
        return Promise.reject(new Error("provider refused"));
      }),
    ).rejects.toThrow("provider refused");
    expect(waiting()).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it("reads the latest runs of many Pods with a fixed set of narrow queries", () => {
  job(a, "job-active");
  job(b, "job-a");
  job(b, "job-z", "failed");
  progress(a, "doc-2", "embedding");
  progress(a, "doc-1", "embedding");
  progress(a, "doc-0", "embedded");
  progress(b, "doc-other", "embedding");
  const queries = vi.spyOn(store._internal.db, "prepare");
  const rows = capsuleRunSummaries(store);
  expect(rows.get(empty)).toBeUndefined();
  expect(rows.get(b)).toMatchObject({ status: "failed", lastErrorCode: "READ_FAILED" });
  expect(rows.get(b)).not.toHaveProperty("largeDocument");
  expect(rows.get(b)).not.toHaveProperty("resumeJobId");
  expect(rows.get(a)).toMatchObject({
    resumableDocuments: 3,
    resumeJobId: "job-active",
    largeDocument: { documentId: "doc-1", processedPages: 1240, embeddedChunkCount: 11420 },
  });
  const sql = queries.mock.calls.map(([statement]) => statement).join(" ");
  expect(queries.mock.calls).toHaveLength(2);
  expect(sql).not.toMatch(
    /SELECT \*|learned_furniture_json|embedding_identity_json|last_error_message/u,
  );
  expect(JSON.stringify([...rows.values()])).not.toContain("private details");
  expect(latestRunErrorCode(store, b)).toBe("READ_FAILED");
  expect(latestRunErrorCode(store, empty)).toBeUndefined();
});

it("keeps live jobs out of recovery and rejects bad tokens on an abandoned run", () => {
  job(a, "job-active");
  job(b, "job-invalid", "running", " leading space");
  localKnowledgeIndexingRegistry.start(String(a));
  localKnowledgeIndexingRegistry.attachJobId(String(a), "job-active");
  const rows = capsuleRunSummaries(store);
  expect(rows.get(a)).not.toHaveProperty("resumeJobId");
  expect(rows.get(b)).not.toHaveProperty("resumeJobId");
});

it("checks all surviving interrupted runs in one read when the list opens", () => {
  job(a, "job-active");
  job(b, "job-second");
  const queries = vi.spyOn(store._internal.db, "prepare");
  recoverAbandonedIndexingJobs(store);
  expect(queries.mock.calls).toHaveLength(1);
  const runs = capsuleRunSummaries(store);
  expect(runs.get(a)?.resumeJobId).toBe("job-active");
  expect(runs.get(b)?.resumeJobId).toBe("job-second");
});

it("counts a resumable page commit but skips a terminal failure and small files", () => {
  job(a, "job-active");
  for (const id of ["retry", "failed", "standard", "ready"]) progress(a, id, "embedding");
  const db = store._internal.db;
  db.exec("UPDATE extraction_checkpoints SET phase = 'failed', chunk_cursor = 0");
  db.prepare(
    "UPDATE extraction_checkpoints SET terminal_diagnostics_json = ? WHERE document_id = 'retry'",
  ).run(JSON.stringify([{ code: "PERSISTENCE_FAILED", severity: "error", message: "private" }]));
  db.exec(
    "UPDATE extraction_checkpoints SET strategy = 'standard-buffer' WHERE document_id = 'standard'",
  );
  db.exec("UPDATE extraction_checkpoints SET phase = 'complete' WHERE document_id = 'ready'");
  const row = capsuleRunSummaries(store).get(a);
  expect(row?.resumableDocuments).toBe(1);
  expect(row).not.toHaveProperty("largeDocument");
});

it("keeps a damaged live run from blocking a resumable neighbour", () => {
  job(a, "job-active");
  job(b, "job-other");
  localKnowledgeIndexingRegistry.start(String(a));
  localKnowledgeIndexingRegistry.attachJobId(String(a), "job-active");
  store._internal.db
    .prepare("UPDATE indexing_jobs SET source_ids_json = ? WHERE id = ?")
    .run("{", "job-active");

  recoverAbandonedIndexingJobs(store);
  const runs = capsuleRunSummaries(store);
  expect(runs.get(a)).toMatchObject({ status: "running" });
  expect(runs.get(a)).not.toHaveProperty("resumeJobId");
  expect(runs.get(b)?.resumeJobId).toBe("job-other");
});

it("requires a fresh start for an abandoned run with unreadable source metadata", () => {
  job(a, "job-abandoned");
  store._internal.db
    .prepare("UPDATE indexing_jobs SET source_ids_json = ? WHERE id = ?")
    .run("{", "job-abandoned");
  expect(capsuleRunSummaries(store).get(a)).not.toHaveProperty("resumeJobId");
  recoverAbandonedIndexingJobs(store);
  expect(capsuleRunSummaries(store).get(a)?.status).toBe("failed");
});
