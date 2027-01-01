// Document corpus lab (#4836): the run. Reads only the cache, never the network.
//
// One job per document, then one job with all documents in one source, then the same all-documents
// job cancelled in the middle and resumed, then the negative control. Every job runs in its own
// measured process (job-runner.mjs) against a fresh store under the run folder.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { DECIDABLE_OUTCOMES, fileNameFor } from "./corpus.mjs";
import { cachePathFor, sha256OfFile } from "./download.mjs";
import { MEMORY_LIMIT_BYTES, NO_PROGRESS_LIMIT_MS, spawnJob } from "./job-runner.mjs";
import { isRedAtRightPlace, selectControlEntries } from "./negative-control.mjs";
import { UNATTRIBUTED, causeProblems, outcomeKey } from "./outcome.mjs";

/** Raised for a condition that makes the run's result untrustworthy (exit code 2). */
export class BenchFailure extends Error {
  constructor(reason) {
    super(reason);
    this.name = "BenchFailure";
    this.reason = reason;
  }
}

/**
 * Splits the list into cached documents and the ones the run cannot use, with the reason. A file the
 * download refused keeps the download's reason (for example `checksum-mismatch` for a source whose
 * bytes changed), so the run table names it, not only the download report.
 */
export async function checkAvailability(corpus, cacheDir, downloadStatus = new Map()) {
  const available = [];
  const unavailable = [];
  for (const entry of corpus.documents) {
    const path = cachePathFor(cacheDir, entry);
    if (!existsSync(path)) {
      unavailable.push({ entry, outcome: downloadStatus.get(entry.id) ?? "not-available" });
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

// Antivirus scanners and a closing SQLite handle can hold a file for a moment on Windows.
const REMOVE_OPTIONS = Object.freeze({
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 200,
});

function removeJobFolders(ctx, name, folders) {
  try {
    for (const folder of folders) rmSync(folder, REMOVE_OPTIONS);
  } catch {
    ctx.log(`kept the folders of ${name}: they could not be removed`);
  }
}

/**
 * The server's deny-list predicate, loaded only when a job is about to run: the lab's other
 * commands need no build, and a missing build is the lab's failure, never a crash read as a finding.
 */
export async function loadDenyCheck(importImpl = () => import("@oscharko-dev/keiko-workspace")) {
  try {
    const { isDenied } = await importImpl();
    if (typeof isDenied === "function") return isDenied;
  } catch {
    // The package cannot be loaded: named below as the lab's failure.
  }
  throw new BenchFailure("the product is not built; run npm run build:packages");
}

/** Runs one job over the given documents in a fresh folder and store; returns its classified end. */
export async function runJob(ctx, name, documents, extra = {}) {
  const isDenied = ctx.isDenied ?? (await loadDenyCheck());
  const jobDir = join(ctx.runDir, "jobs", name);
  const docsDir = join(jobDir, "docs");
  const storeDir = join(jobDir, "store");
  placeDocuments(ctx, docsDir, documents);
  // The server refuses a source whose real path lies in a denied location before it indexes
  // (`canonicalizeCapsuleSourceRoots`); a job there would only measure the lab's placement. Only the
  // deny list is public; its rule for Keiko's own installation and data folders is not. The path
  // is resolved natively, as the server's `nodeWorkspaceFs.realPath` does, so a substituted drive or a
  // short name resolves to the same folder the server would check.
  const realPath = ctx.realPath ?? realpathSync.native;
  if (isDenied(realPath(docsDir))) {
    removeJobFolders(ctx, name, [docsDir, storeDir]);
    throw new BenchFailure(
      "the lab folder is in a location the server refuses to index; pass --lab-dir outside it",
    );
  }
  const job = await ctx.spawn(
    { mode: extra.mode ?? "single", docsDir, storeDir, ...extra },
    { jobDir, memoryLimitBytes: ctx.memoryLimitBytes, noProgressMs: ctx.noProgressMs },
  );
  if (!ctx.keepStores) removeJobFolders(ctx, name, [docsDir, storeDir]);
  if (job.status === "bench-error") {
    throw new BenchFailure(
      `the lab failed inside job ${name} (its setup, its own tracking or its own files)`,
    );
  }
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
  if (typeof result.job.lastErrorCode === "string") {
    return { outcome: "failed", cause: result.job.lastErrorCode, unnamed: true };
  }
  return { outcome: "missing" };
}

// The product raises a counter for every document it settles before the event leaves, so its
// counters must equal the documents the lab saw settle in every run that reached its end.
function countersContradictEvents(run) {
  if (run.job?.status === "no-terminal-event" || typeof run.settledSeen !== "number") return false;
  return settledAtCancel(run.job) !== run.settledSeen;
}

function runProblems(run) {
  const problems = [];
  if (run.notRunning === false) problems.push("job-left-running");
  if (run.escaped !== null) problems.push("escaped-throw");
  problems.push(...(run.malformedEvents ?? []));
  if (countersContradictEvents(run)) problems.push("job-counters-inconsistent");
  return problems;
}

function afterJobProblems(result) {
  return (result.afterJobErrors ?? []).map((error) => `after-job-error:${error}`);
}

function jobProblems(result) {
  const problems = [...runProblems(result), ...afterJobProblems(result)];
  if (result.documents[UNATTRIBUTED] !== undefined) problems.push("unattributed-event");
  return problems;
}

// Causes the discovery walk itself can report (walk.ts); the product leaves those failures out of
// its majority count, so an expectation of one cannot fix the job's status.
const WALK_CAUSES = new Set(
  ["CANCELLED", "INVALID_SCOPE", "LIMIT_REACHED", "PATH_ESCAPE", "READ_FAILED", "STAT_FAILED"].map(
    (code) => `DISCOVERY_FAILED:${code}`,
  ),
);

/**
 * The status a job over these entries must end with, from their fixed expectations and the
 * product's own rule (orchestrator `resolveJobStatus`): every document failing ends `failed`; so
 * do more failed documents than documents indexed or skipped. The product leaves only walk-level
 * scope errors out of that count; an entry expected to fail with a cause the walk can also report
 * may fall on either side, so it leaves the status open, as do undecided entries that could tip
 * the rule.
 */
export function expectedJobStatus(entries) {
  const outcomes = entries.map((entry) => entry.expected);
  // A cause the discovery walk can also report may be counted apart by the product: leave it open.
  if (outcomes.some((e) => e.outcome === "failed" && WALK_CAUSES.has(e.cause))) return undefined;
  const count = (test) => outcomes.filter(test).length;
  const healthy = count((e) => e.outcome === "indexed" || e.outcome === "skipped-unsupported");
  const failed = count((e) => e.outcome === "failed");
  const undecided = count((e) => e.outcome === "undecided");
  if (undecided === 0 && failed > 0 && healthy === 0) return "failed";
  if (failed > healthy + undecided) return "failed";
  if (healthy > 0 && failed + undecided <= healthy) return "succeeded";
  return undefined;
}

/** Problems with how the job itself ended: an unexpected status, or a badly named job cause. */
export function jobStatusProblems(summary, expectedStatus) {
  const problems = [];
  // A job that never reached its end is a finding even where its documents leave the status open.
  if (summary.status === "no-terminal-event") {
    problems.push("job-without-end");
  } else if (expectedStatus !== undefined && summary.status !== expectedStatus) {
    problems.push(`job-status:${String(summary.status)}`);
  }
  if (typeof summary.lastErrorCode === "string") {
    problems.push(
      ...causeProblems({ outcome: "failed", cause: summary.lastErrorCode }).map(
        (problem) => `job-${problem}`,
      ),
    );
  }
  return problems;
}

// The lab cancels only in the cancel step: a single or all-documents job that ends `cancelled` was
// never asked to, whatever its documents leave open.
function uncancelledJobProblems(summary) {
  return summary.status === "cancelled" ? ["cancelled-without-cancel"] : [];
}

/** The observed outcome of one document in a single-document job, and every broken invariant. */
export function observeSingle(job, fileName, expectedStatus) {
  if (job.status !== "completed")
    return { observed: { outcome: job.status }, problems: [job.status] };
  const { result } = job;
  const { unnamed, ...outcome } = documentObservation(result, fileName);
  const observed = {
    ...outcome,
    chunks: result.counts?.chunkCount ?? null,
    vectors: result.counts?.vectorCount ?? null,
    jobStatus: result.job.status,
  };
  const problems = [
    ...jobProblems(result),
    ...causeProblems(observed),
    ...jobStatusProblems(result.job, expectedStatus),
    ...uncancelledJobProblems(result.job),
  ];
  if (observed.outcome === "missing") problems.push("no-document-outcome");
  // No entry can expect this outcome (empty, not embedded, unchanged): a finding even where the
  // entry is undecided.
  else if (!DECIDABLE_OUTCOMES.has(observed.outcome)) {
    problems.push(`outcome-no-entry-expects:${observed.outcome}`);
  }
  // The job failed but no event named the document: the cause comes from the job, not the document.
  if (unnamed === true) problems.push("failure-not-named-for-document");
  return { observed, problems };
}

async function runSingles(ctx, available) {
  const records = ctx.records;
  for (const entry of available) {
    const job = await runJob(ctx, `single-${entry.id}`, [{ entry }]); // NOSONAR typescript:S9382 -- one measured job at a time keeps memory figures per document.
    const expectedStatus = expectedJobStatus([entry]);
    records.set(entry.id, { job, ...observeSingle(job, fileNameFor(entry), expectedStatus) });
  }
  return records;
}

function projection(result, available) {
  const out = {};
  for (const entry of available) out[entry.id] = outcomeKey(result.documents[fileNameFor(entry)]);
  return out;
}

// Only documents both sides measured are compared: a side without a key is not comparable.
function differingIds(left, right) {
  return Object.keys(left).filter((id) => right[id] !== undefined && left[id] !== right[id]);
}

// A job that left a result and reached its end; any other measured nothing to compare with.
function endedJob(job) {
  return job.status === "completed" && job.result.job.status !== NO_END;
}

// The single jobs' outcomes; a document whose single job left no result or no end has no key, so
// no difference is claimed for it (its job is a finding anyway).
function singleKeys(records, available) {
  const out = {};
  for (const entry of available) {
    const { job } = records.get(entry.id);
    if (endedJob(job)) out[entry.id] = outcomeKey(job.result.documents[fileNameFor(entry)]);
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
  // Without a result nothing was compared with the single jobs: `differsFromSingle` is null.
  if (job.status !== "completed")
    return { status: job.status, problems: [job.status], differsFromSingle: null, job };
  const own = projection(job.result, available);
  // Without an end the job did not reach every document, so no difference was measured either.
  const differsFromSingle = endedJob(job)
    ? differingIds(own, singleKeys(records, available))
    : null;
  return {
    status: job.result.job.status,
    problems: [
      ...jobProblems(job.result),
      ...jobStatusProblems(job.result.job, expectedJobStatus(available)),
      ...uncancelledJobProblems(job.result.job),
    ],
    differsFromSingle,
    counts: job.result.counts,
    projection: own,
    job,
  };
}

/**
 * Why a cancel-resume job cannot be judged for "in the middle": its own findings, if any, with how
 * the cancelled run broke the cancel whenever it reached its end.
 */
function cancelResumeFindings(result, available, cancelAfter) {
  const { cancelled } = result;
  const ended = cancelled.job.status !== "no-terminal-event";
  let marker = null;
  if (result.resumed === null) marker = "resume-not-reached";
  else if (!ended) marker = "cancelled-run-without-end";
  if (marker === null) return [];
  // Work started after the cancel is named wherever the run stopped, an end or not.
  const late = lateWork(cancelled) > 0 ? ["cancel-not-honoured"] : [];
  const breaches = ended ? cancelBreach(cancelled, available.length, cancelAfter) : late;
  return [...new Set([...breaches, ...bothRunsProblems(result, available), marker])];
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

/**
 * Every way the cancelled run broke the cancel contract, or none for the only two outcomes that are not
 * the product's finding: it ended `cancelled` in the middle (judged further), or it settled every
 * document, by its counters and by the events the lab saw alike, only through work already under
 * way when the cancel came (the lab could not test). Every other outcome is named, fail-closed: a
 * fatal failure, which wins over a cancel in the product (resolveJobStatus); fewer settled documents
 * than the cancel waited for; `cancelled` though the lab never sent the cancel; a cancel ignored to
 * the end; work started after the cancel, also next to a fatal failure; or counters that contradict
 * the corpus size or the documents the lab saw settle.
 */
function cancelBreach(cancelled, corpusSize, cancelAfter) {
  const { status } = cancelled.job;
  const late = lateWork(cancelled) > 0 ? ["cancel-not-honoured"] : [];
  if (status === "failed") {
    return [`cancelled-run-failed:${String(cancelled.job.lastErrorCode)}`, ...late];
  }
  if (cancelled.abortSent !== true) {
    return [
      status === "cancelled"
        ? "cancelled-without-cancel"
        : `cancel-not-reached:${String(cancelAfter)}`,
    ];
  }
  if (status !== "cancelled") return ["cancel-not-honoured"];
  return [...cancelledRunBreach(cancelled, corpusSize, cancelAfter), ...late];
}

// A run that ended `cancelled` on the lab's cancel: its counters must fit the corpus and what the lab
// saw, and it must have started nothing new after the cancel. Only the rest of the group already
// settled when the cancel came may follow it: a document first reported or an embedding requested
// after the cancel is new work, wherever the run stopped.
function cancelledRunBreach(cancelled, corpusSize, cancelAfter) {
  const settled = settledAtCancel(cancelled.job);
  const fits = settled >= cancelAfter && settled <= corpusSize;
  return !fits || countersContradictEvents(cancelled) ? ["job-counters-inconsistent"] : [];
}

function lateWork(cancelled) {
  return (cancelled.startedAfterAbort ?? 0) + (cancelled.embeddingAfterAbort ?? 0);
}

// A resumed run that reached its end has reported every document, an unchanged one as skipped: one it
// passed over in silence would otherwise keep the cancelled run's outcome and count as equal.
function unreportedProblems({ resumed, resumeUnreported = [] }) {
  if (resumed === null || resumed.job.status === NO_END) return [];
  const count = resumeUnreported.length;
  return count === 0 ? [] : [`resume-document-not-reported:${String(count)}`];
}

// Every problem of both runs that does not depend on where the cancel landed, in one place for every
// path of the step. A resumed run that never came (the store did not reopen) adds none.
function bothRunsProblems(result, available) {
  const { cancelled, resumed } = result;
  const resumedProblems =
    resumed === null
      ? []
      : [
          ...runProblems(resumed),
          ...jobStatusProblems(resumed.job, expectedJobStatus(available)),
          // The lab never cancels the resumed run, whatever its documents leave open.
          ...uncancelledJobProblems(resumed.job),
        ];
  const problems = [
    ...runProblems(cancelled),
    ...resumedProblems,
    ...unreportedProblems(result),
    ...afterJobProblems(result),
    // The cancelled run's status is "cancelled" by design; only its cause is judged.
    ...jobStatusProblems(cancelled.job, undefined),
  ];
  if (result.documents[UNATTRIBUTED] !== undefined) problems.push("unattributed-event");
  return [...new Set(problems)];
}

function sameCounts(left, right) {
  return ["documentCount", "chunkCount", "vectorCount"].every((key) => left[key] === right[key]);
}

// A broken cancel contract is the product's finding (see cancelBreach): its problems with every
// problem of both runs, or null when there is none.
function cancelFinding(job, available, cancelAfter) {
  const named = cancelBreach(job.result.cancelled, available.length, cancelAfter);
  if (named.length === 0) return null;
  // The named breach may also be one of the run problems (a counter contradiction): name it once.
  return [...new Set([...named, ...bothRunsProblems(job.result, available)])];
}

// Where the cancelled run stopped, and the work it started after the cancel (0 when healthy).
function cancelPoint(cancelled, corpus) {
  const ended = cancelled.job.status !== "no-terminal-event";
  return {
    // A run that never ended reports no counters: null, shown as such.
    settled: ended ? settledAtCancel(cancelled.job) : null,
    corpus,
    startedAfterCancel: cancelled.startedAfterAbort ?? 0,
    embeddingsAfterCancel: cancelled.embeddingAfterAbort ?? 0,
  };
}

const NO_END = "no-terminal-event";

// A resumed state nobody could measure: the cancel job left no result, or the resumed run never came.
const NOT_COMPARABLE = Object.freeze({
  statusEqual: null,
  countsEqual: null,
  differsFromUninterrupted: null,
});

async function runCancelResume(ctx, available, uninterrupted) {
  const cancelAfter = Math.max(1, Math.floor(available.length / 2));
  const documents = available.map((entry) => ({ entry }));
  const job = await runJob(ctx, "cancel-resume", documents, { mode: "cancel-resume", cancelAfter });
  if (job.status !== "completed") {
    return { status: job.status, problems: [job.status], ...NOT_COMPARABLE, job };
  }
  const { cancelled, resumed, counts } = job.result;
  const cancelledAt = cancelPoint(cancelled, available.length);
  // Every path with a resumed run compares its state with the uninterrupted job, whatever else broke.
  const state =
    resumed === null
      ? { fields: NOT_COMPARABLE, same: false }
      : resumedState(job.result, available, uninterrupted);
  const judged = { cancelledAt, ...state.fields, counts };
  const early = cancelResumeFindings(job.result, available, cancelAfter);
  if (early.length > 0) return { status: "not-judged", problems: early, ...judged, job };
  const breach = cancelFinding(job, available, cancelAfter);
  if (breach !== null) return { status: "not-judged", problems: breach, ...judged, job };
  const problems = bothRunsProblems(job.result, available);
  if (!cancelledMidway(cancelled, available.length)) {
    // The lab could not test the cancel itself, but any other problem of both runs, and a resumed
    // state that differs from the uninterrupted job, is still the product's finding; only a step with
    // neither ends the run as a lab failure, and stays visible with where the cancel landed.
    if (problems.length > 0 || !state.same) {
      return { status: "not-judged", problems, ...judged, job };
    }
    ctx.cancelResume = { status: "not-judged", problems: [], ...judged };
    throw new BenchFailure("the cancelled job did not stop in the middle of the corpus");
  }
  return { status: resumed.job.status, midway: true, problems, ...judged, job };
}

// The resumed state against the uninterrupted all-documents job: status, pod counts, and every
// document's outcome and cause. A side without a result (an all-documents job that crashed, hung or
// hit the memory limit), without an end (job-without-end) or without pod counts (a failed pod
// summary), each that job's named finding, leaves the field null, not comparable, never a difference
// nobody measured; such a state is never the same.
function resumedState(result, available, uninterrupted) {
  const { resumed, counts } = result;
  const ran =
    uninterrupted.projection !== undefined &&
    uninterrupted.status !== NO_END &&
    resumed.job.status !== NO_END;
  const bothCounts = ran && counts !== null && uninterrupted.counts != null;
  const fields = {
    statusEqual: ran ? resumed.job.status === uninterrupted.status : null,
    countsEqual: bothCounts ? sameCounts(counts, uninterrupted.counts) : null,
    differsFromUninterrupted: ran
      ? differingIds(projection(result, available), uninterrupted.projection)
      : null,
  };
  const same =
    fields.statusEqual === true &&
    fields.countsEqual === true &&
    fields.differsFromUninterrupted.length === 0;
  return { fields, same };
}

async function runNegativeControl(ctx, available) {
  const controls = selectControlEntries(available);
  if (controls === undefined)
    throw new BenchFailure("the corpus offers no PDF and Office file for the negative control");
  const entries = [];
  for (const { entry, damage, apply } of controls) {
    const bytes = apply(readFileSync(cachePathFor(ctx.cacheDir, entry)));
    const job = await runJob(ctx, `negative-control-${entry.id}`, [{ entry, bytes }]); // NOSONAR typescript:S9382 -- the two damaged copies run one after the other.
    const { observed, problems } = observeSingle(job, fileNameFor(entry), "failed");
    // Red counts only with the cause named for the damaged document itself and no other problem.
    const red = problems.length === 0 && isRedAtRightPlace(observed);
    entries.push({ id: entry.id, damage, observed, problems, red });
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
    records: new Map(),
  };
  mkdirSync(ctx.runDir, { recursive: true });
  const { available, unavailable } = await checkAvailability(
    corpus,
    ctx.cacheDir,
    options.downloadStatus,
  );
  if (available.length === 0)
    throw new BenchFailure("no corpus document is in the cache; run download first");
  try {
    const records = await runSingles(ctx, available);
    const allDocuments = await runAllDocuments(ctx, available, records);
    ctx.allDocuments = allDocuments;
    const cancelResume = await runCancelResume(ctx, available, allDocuments);
    ctx.cancelResume = cancelResume;
    const negativeControl = await runNegativeControl(ctx, available);
    return { available, unavailable, records, allDocuments, cancelResume, negativeControl, ctx };
  } catch (error) {
    // The single-job rows and the all-documents job gathered so far stay in the failed result.
    if (error instanceof BenchFailure) {
      error.partial = {
        available,
        records: ctx.records,
        allDocuments: ctx.allDocuments,
        cancelResume: ctx.cancelResume,
      };
    }
    throw error;
  }
}
