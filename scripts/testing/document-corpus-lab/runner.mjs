// Document corpus lab (#4836): the run. Reads only the cache, never the network.
//
// One job per document, then one job with all documents in one source, then the same all-documents
// job cancelled in the middle and resumed, then the negative control. Every job runs in its own
// measured process (job-runner.mjs) against a fresh store under the run folder.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { fileNameFor } from "./corpus.mjs";
import { cachePathFor, sha256OfFile } from "./download.mjs";
import { MEMORY_LIMIT_BYTES, NO_PROGRESS_LIMIT_MS, spawnJob } from "./job-runner.mjs";
import { isRedAtRightPlace, selectControlEntries } from "./negative-control.mjs";
import { causeProblems, outcomeKey } from "./outcome.mjs";

/** Raised for a condition that makes the run's result untrustworthy (exit code 2). */
export class BenchFailure extends Error {
  constructor(reason) {
    super(reason);
    this.name = "BenchFailure";
    this.reason = reason;
  }
}

/** Splits the list into cached documents and the ones the run cannot use, with the reason. */
export async function checkAvailability(corpus, cacheDir) {
  const available = [];
  const unavailable = [];
  for (const entry of corpus.documents) {
    const path = cachePathFor(cacheDir, entry);
    if (!existsSync(path)) {
      unavailable.push({ entry, outcome: "not-available" });
      continue;
    }
    const digest = await sha256OfFile(path); // NOSONAR typescript:S9382 -- digests are checked one file at a time to bound memory.
    if (digest === entry.sha256) available.push(entry);
    else unavailable.push({ entry, outcome: "checksum-mismatch" });
  }
  return { available, unavailable };
}

function placeDocuments(ctx, docsDir, documents) {
  mkdirSync(docsDir, { recursive: true });
  for (const { entry, bytes } of documents) {
    const target = join(docsDir, fileNameFor(entry));
    if (bytes === undefined) copyFileSync(cachePathFor(ctx.cacheDir, entry), target);
    else writeFileSync(target, bytes);
  }
}

/** Runs one job over the given documents in a fresh folder and store; returns its classified end. */
export async function runJob(ctx, name, documents, extra = {}) {
  const jobDir = join(ctx.runDir, "jobs", name);
  const docsDir = join(jobDir, "docs");
  const storeDir = join(jobDir, "store");
  placeDocuments(ctx, docsDir, documents);
  const job = await ctx.spawn(
    { mode: extra.mode ?? "single", docsDir, storeDir, ...extra },
    { jobDir, memoryLimitBytes: ctx.memoryLimitBytes, noProgressMs: ctx.noProgressMs },
  );
  if (!ctx.keepStores) {
    rmSync(docsDir, { recursive: true, force: true });
    rmSync(storeDir, { recursive: true, force: true });
  }
  if (job.status === "bench-error") throw new BenchFailure(`job ${name} could not set itself up`);
  ctx.log(`${job.status === "completed" ? "ran" : job.status} ${name}`);
  return job;
}

function documentObservation(result, fileName) {
  const doc = result.documents[fileName];
  if (doc !== undefined) {
    return doc.cause === undefined
      ? { outcome: doc.outcome }
      : { outcome: doc.outcome, cause: doc.cause, messageSha256: doc.messageSha256 };
  }
  if (result.job.lastErrorCode !== null) {
    return { outcome: "failed", cause: result.job.lastErrorCode };
  }
  return { outcome: "missing" };
}

function jobProblems(result) {
  const problems = [];
  if (!result.notRunning) problems.push("job-left-running");
  if (result.escaped !== null) problems.push("escaped-throw");
  if (result.documents["(unattributed)"] !== undefined) problems.push("unattributed-event");
  return problems;
}

/** The observed outcome of one document in a single-document job, and every broken invariant. */
export function observeSingle(job, fileName) {
  if (job.status !== "completed")
    return { observed: { outcome: job.status }, problems: [job.status] };
  const { result } = job;
  const observed = {
    ...documentObservation(result, fileName),
    chunks: result.counts.chunkCount,
    vectors: result.counts.vectorCount,
    jobStatus: result.job.status,
  };
  const problems = [...jobProblems(result), ...causeProblems(observed)];
  if (observed.outcome === "missing") problems.push("no-document-outcome");
  return { observed, problems };
}

async function runSingles(ctx, available) {
  const records = new Map();
  for (const entry of available) {
    const job = await runJob(ctx, `single-${entry.id}`, [{ entry }]); // NOSONAR typescript:S9382 -- one measured job at a time keeps memory figures per document.
    records.set(entry.id, { job, ...observeSingle(job, fileNameFor(entry)) });
  }
  return records;
}

function projection(result, available) {
  const out = {};
  for (const entry of available) out[entry.id] = outcomeKey(result.documents[fileNameFor(entry)]);
  return out;
}

function differingIds(left, right) {
  return Object.keys(left).filter((id) => left[id] !== right[id]);
}

function singleKeys(records, available) {
  const out = {};
  for (const entry of available) {
    const { job } = records.get(entry.id);
    out[entry.id] =
      job.status === "completed"
        ? outcomeKey(job.result.documents[fileNameFor(entry)])
        : job.status;
  }
  return out;
}

async function runAllDocuments(ctx, available, records) {
  const job = await runJob(
    ctx,
    "all-documents",
    available.map((entry) => ({ entry })),
    { mode: "all" },
  );
  if (job.status !== "completed") return { status: job.status, problems: [job.status], job };
  const own = projection(job.result, available);
  return {
    status: job.result.job.status,
    problems: jobProblems(job.result),
    differsFromSingle: differingIds(own, singleKeys(records, available)),
    counts: job.result.counts,
    projection: own,
    job,
  };
}

// Settled documents of the cancelled run, counted against the whole corpus: the product may not have
// discovered every document yet when the cancel lands.
function settledAtCancel(job) {
  return job.processedDocuments + job.failedDocuments + job.skippedDocuments;
}

function cancelledMidway(cancelled, corpusSize) {
  const settled = settledAtCancel(cancelled.job);
  return cancelled.job.status === "cancelled" && settled >= 1 && settled < corpusSize;
}

function sameCounts(left, right) {
  return ["documentCount", "chunkCount", "vectorCount"].every((key) => left[key] === right[key]);
}

async function runCancelResume(ctx, available, uninterrupted) {
  const cancelAfter = Math.max(1, Math.floor(available.length / 2));
  const documents = available.map((entry) => ({ entry }));
  const job = await runJob(ctx, "cancel-resume", documents, { mode: "cancel-resume", cancelAfter });
  if (job.status !== "completed") return { status: job.status, problems: [job.status], job };
  const { cancelled, resumed, counts } = job.result;
  if (!cancelledMidway(cancelled, available.length)) {
    throw new BenchFailure("the cancelled job did not stop in the middle of the corpus");
  }
  const own = projection(job.result, available);
  const problems = [cancelled, resumed].flatMap((run) => jobProblems({ ...run, documents: {} }));
  return {
    status: resumed.job.status,
    midway: true,
    cancelledAt: { settled: settledAtCancel(cancelled.job), corpus: available.length },
    problems,
    statusEqual: resumed.job.status === uninterrupted.status,
    countsEqual: uninterrupted.counts !== undefined && sameCounts(counts, uninterrupted.counts),
    differsFromUninterrupted:
      uninterrupted.projection === undefined ? [] : differingIds(own, uninterrupted.projection),
    counts,
    job,
  };
}

async function runNegativeControl(ctx, available) {
  const controls = selectControlEntries(available);
  if (controls === undefined)
    throw new BenchFailure("the corpus offers no PDF and Office file for the negative control");
  const entries = [];
  for (const { entry, damage, apply } of controls) {
    const bytes = apply(readFileSync(cachePathFor(ctx.cacheDir, entry)));
    const job = await runJob(ctx, `negative-control-${entry.id}`, [{ entry, bytes }]); // NOSONAR typescript:S9382 -- the two damaged copies run one after the other.
    const { observed, problems } = observeSingle(job, fileNameFor(entry));
    entries.push({ id: entry.id, damage, observed, problems, red: isRedAtRightPlace(observed) });
  }
  return { entries, ok: entries.every((entry) => entry.red) };
}

/**
 * Runs the whole corpus. Returns the raw parts the result file is built from; throws BenchFailure
 * when the run cannot produce a trustworthy result.
 */
export async function runCorpus(corpus, options) {
  const ctx = {
    cacheDir: options.cacheDir,
    runDir: options.runDir,
    spawn: options.spawn ?? spawnJob,
    keepStores: options.keepStores ?? false,
    memoryLimitBytes: options.memoryLimitBytes ?? MEMORY_LIMIT_BYTES,
    noProgressMs: options.noProgressMs ?? NO_PROGRESS_LIMIT_MS,
    log: options.log ?? console.log,
  };
  mkdirSync(ctx.runDir, { recursive: true });
  const { available, unavailable } = await checkAvailability(corpus, ctx.cacheDir);
  if (available.length === 0)
    throw new BenchFailure("no corpus document is in the cache; run download first");
  const records = await runSingles(ctx, available);
  const allDocuments = await runAllDocuments(ctx, available, records);
  const cancelResume = await runCancelResume(ctx, available, allDocuments);
  const negativeControl = await runNegativeControl(ctx, available);
  return { available, unavailable, records, allDocuments, cancelResume, negativeControl, ctx };
}
