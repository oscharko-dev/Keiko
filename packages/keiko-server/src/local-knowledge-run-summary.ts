// The latest processing run of a Knowledge Pod, as the pod list projects it
// (design-system/knowledge-pods.html#long, the row states). Body-free by construction: the job's
// status, document counts, times and its closed error code. The job's message, its source ids and
// its resume token never leave this module; the resume id is the job id the reindex route already
// accepts, and it is present only while the server can continue that job.

import type {
  IndexingJobStatus,
  KnowledgeCapsuleId,
  LocalKnowledgeCapsuleRunSummary,
} from "@oscharko-dev/keiko-contracts";
import { INDEXING_JOB_STATUSES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";
import {
  latestIndexingJobPerPod,
  podReadingCounters,
  withKnowledgeSnapshot,
  type KnowledgeStore,
  type LatestIndexingJob,
  type PodReadingCounters,
} from "@oscharko-dev/keiko-local-knowledge";
import { localKnowledgeIndexingRegistry } from "./local-knowledge-indexing-registry.js";
import { indexingRecoveryState } from "./local-knowledge-store-open.js";

// A closed machine code, never prose: anything else is dropped rather than shown.
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/u;

function isJobStatus(value: string): value is IndexingJobStatus {
  return (INDEXING_JOB_STATUSES as readonly string[]).includes(value);
}

function safeErrorCode(code: unknown): string | undefined {
  return typeof code === "string" && ERROR_CODE.test(code) ? code : undefined;
}

// A grounded question only needs the error flag for its own Pod.
export function latestRunErrorCode(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
): string | undefined {
  const row = store._internal.db
    .prepare(
      "SELECT last_error_code, status FROM indexing_jobs WHERE capsule_id = :c " +
        "ORDER BY started_at DESC, id DESC LIMIT 1",
    )
    .get({ c: String(capsuleId) });
  return row !== undefined && typeof row.status === "string" && isJobStatus(row.status)
    ? safeErrorCode(row.last_error_code)
    : undefined;
}

function resumableJobId(job: LatestIndexingJob): string | undefined {
  if (job.status !== "running") return undefined;
  return indexingRecoveryState(job.capsuleId, job) === "resumable" ? job.id : undefined;
}

function pendingSearch(
  job: LatestIndexingJob,
): Pick<LocalKnowledgeCapsuleRunSummary, "searchModelWaitMs"> {
  if (job.status !== "running") return {};
  const wait = localKnowledgeIndexingRegistry.searchModelWaitMs(job.id);
  return wait === undefined ? {} : { searchModelWaitMs: wait };
}

function projectJob(
  job: LatestIndexingJob,
  progress: PodReadingCounters | undefined,
): LocalKnowledgeCapsuleRunSummary | undefined {
  if (!isJobStatus(job.status)) return undefined;
  const running = job.status === "running";
  const resumeJobId = resumableJobId(job);
  const lastErrorCode = safeErrorCode(job.lastErrorCode);
  const largeDocument = running ? progress?.largeDocument : undefined;
  return {
    status: job.status,
    startedAt: job.startedAt,
    totalDocuments: job.totalDocuments,
    processedDocuments: job.processedDocuments,
    failedDocuments: job.failedDocuments,
    skippedDocuments: job.skippedDocuments,
    resumableDocuments: progress?.resumableDocuments ?? 0,
    ...(job.finishedAt === null ? {} : { finishedAt: job.finishedAt }),
    ...(lastErrorCode === undefined ? {} : { lastErrorCode }),
    ...(resumeJobId === undefined ? {} : { resumeJobId }),
    ...(largeDocument === undefined ? {} : { largeDocument }),
    ...pendingSearch(job),
  };
}

/** One read snapshot for the job rows and the resumable progress of the whole Pod list. */
export function capsuleRunSummaries(
  store: KnowledgeStore,
): ReadonlyMap<KnowledgeCapsuleId, LocalKnowledgeCapsuleRunSummary> {
  return withKnowledgeSnapshot(store, "read", () => {
    const summaries = new Map<KnowledgeCapsuleId, LocalKnowledgeCapsuleRunSummary>();
    const latest = latestIndexingJobPerPod(store);
    if (latest.length === 0) return summaries;
    const counters = podReadingCounters(store);
    for (const job of latest) {
      const row = projectJob(job, counters.get(job.capsuleId));
      if (row !== undefined) summaries.set(job.capsuleId, row);
    }
    return summaries;
  });
}
