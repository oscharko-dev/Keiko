// Document corpus lab (#4836): the result file, the "property by result" table, exit codes and the
// comparison of two runs.
//
// The result holds no document content, path or message: ids, properties, digests, sizes, closed
// outcomes and cause codes, message digests, counts, durations and peak memory.
//
// Exit codes: 0 every decided document as expected and every invariant held; 1 at least one
// finding; 2 the lab itself failed (invalid list, missing build or cache, negative control not red,
// cancel not in the middle), so the result does not count.
import { REQUIRED_PROPERTIES, OPTIONAL_PROPERTIES } from "./corpus.mjs";
import { judge } from "./outcome.mjs";

const BENCH_VERSION = 1;
export const EXIT_OK = 0;
export const EXIT_FINDINGS = 1;
export const EXIT_BENCH_FAILURE = 2;

// Fields that differ between two healthy runs and are left out of `compare`.
// Where the cancel lands is compared: extraction is sequential and the cancel is sent at a fixed
// settled count, so a shift between two runs is a determinism finding.
const VOLATILE_KEYS = new Set(["durationMs", "peakRssBytes", "runId"]);

function verdictFor(entry, record) {
  if (record.problems.length > 0) return "finding";
  return judge(entry.expected, record.observed);
}

function documentRow(entry, record) {
  return {
    id: entry.id,
    properties: entry.properties,
    url: entry.url,
    sha256: entry.sha256,
    sizeBytes: entry.sizeBytes,
    expected: entry.expected,
    observed: record.observed,
    problems: record.problems,
    verdict: verdictFor(entry, record),
    durationMs: record.job?.durationMs ?? null,
    peakRssBytes: record.job?.peakRssBytes ?? null,
  };
}

function unavailableRow({ entry, outcome }) {
  return documentRow(entry, { observed: { outcome }, problems: [outcome] });
}

function batchSection(part) {
  if (part === undefined) return undefined;
  const { job, ...rest } = part;
  return { ...rest, durationMs: job?.durationMs ?? null, peakRssBytes: job?.peakRssBytes ?? null };
}

function countVerdicts(rows) {
  const counts = { "as-expected": 0, finding: 0, undecided: 0 };
  for (const row of rows) counts[row.verdict] += 1;
  return counts;
}

function batchFindings(allDocuments, cancelResume) {
  const findings = [];
  if (allDocuments.problems.length > 0) findings.push("all-documents-invariant");
  if ((allDocuments.differsFromSingle ?? []).length > 0)
    findings.push("all-documents-differs-from-single");
  if (cancelResume.problems.length > 0) findings.push("cancel-resume-invariant");
  if (cancelResume.statusEqual === false || cancelResume.countsEqual === false) {
    findings.push("cancel-resume-state-differs");
  }
  if (notComparable(cancelResume)) findings.push("cancel-resume-not-comparable");
  if ((cancelResume.differsFromUninterrupted ?? []).length > 0)
    findings.push("cancel-resume-document-differs");
  return findings;
}

/** The exit code a finished result asks for. */
function exitCodeFor(result) {
  if (result.benchFailure !== null) return EXIT_BENCH_FAILURE;
  if (result.summary.finding > 0 || result.batchFindings.length > 0) return EXIT_FINDINGS;
  return EXIT_OK;
}

/** Builds the result document from the run's raw parts. */
export function buildResult({ corpus, run, setup, benchFailure = null, runId }) {
  const rows = [
    ...run.available.map((entry) => documentRow(entry, run.records.get(entry.id))),
    ...run.unavailable.map(unavailableRow),
  ];
  const order = new Map(corpus.documents.map((entry, index) => [entry.id, index]));
  rows.sort((a, b) => order.get(a.id) - order.get(b.id));
  const negativeControl = run.negativeControl;
  const failure =
    benchFailure ??
    (negativeControl.ok ? null : { reason: "negative control not red at the right place" });
  const result = {
    benchVersion: BENCH_VERSION,
    runId,
    corpusDigest: corpus.digest,
    corpusEntries: corpus.documents.length,
    uncoveredProperties: corpus.uncoveredProperties ?? [],
    setup,
    documents: rows,
    allDocuments: batchSection(run.allDocuments),
    cancelResume: batchSection(run.cancelResume),
    negativeControl,
    batchFindings: batchFindings(run.allDocuments, run.cancelResume),
    summary: countVerdicts(rows),
    benchFailure: failure,
  };
  return { ...result, exitCode: exitCodeFor(result) };
}

// A whole-corpus job that ended before the failure: its status and problems, which may hold the
// product's own finding, and for the cancel step where the cancel landed.
function partialJob(job) {
  if (job === undefined) return null;
  const { status, problems, cancelledAt } = job;
  return cancelledAt === undefined ? { status, problems } : { status, problems, cancelledAt };
}

function partialRows(partial) {
  if (partial === undefined) return [];
  return partial.available
    .filter((entry) => partial.records.has(entry.id))
    .map((entry) => documentRow(entry, partial.records.get(entry.id)));
}

/**
 * The result of a run that could not finish: the failure, the exit code and the single-document
 * rows gathered before it, which do not count but keep what was observed.
 */
export function failedResult({ corpus, setup, reason, runId, partial }) {
  return {
    benchVersion: BENCH_VERSION,
    runId,
    corpusDigest: corpus?.digest ?? null,
    setup,
    benchFailure: { reason },
    partialDocuments: partialRows(partial),
    partialAllDocuments: partialJob(partial?.allDocuments),
    partialCancelResume: partialJob(partial?.cancelResume),
    exitCode: EXIT_BENCH_FAILURE,
  };
}

function propertyRows(documents, uncovered = []) {
  const reasons = new Map(uncovered.map((item) => [item.property, item.reason]));
  return [...REQUIRED_PROPERTIES, ...OPTIONAL_PROPERTIES].flatMap((property) => {
    const rows = documents.filter((row) => row.properties.includes(property));
    if (rows.length === 0 && reasons.has(property)) {
      return [`| ${property} | 0, not covered: ${reasons.get(property)} | - | - | - |`];
    }
    if (rows.length === 0) return [];
    const counts = countVerdicts(rows);
    return [
      `| ${property} | ${String(rows.length)} | ${String(counts["as-expected"])} | ${String(counts.finding)} | ${String(counts.undecided)} |`,
    ];
  });
}

function describe(outcome) {
  return outcome.cause === undefined ? outcome.outcome : `${outcome.outcome} ${outcome.cause}`;
}

// The one header of every document table, in step with `documentLines`.
const DOCUMENT_HEADER = [
  "| Id | Address | Properties | Expected | Observed | Problems | Verdict |",
  "| --- | --- | --- | --- | --- | --- | --- |",
];

function documentLines(documents) {
  return documents.map(
    (row) =>
      `| ${row.id} | ${row.url} | ${row.properties.join(", ")} | ${describe(row.expected)} | ${describe(row.observed)} | ${row.problems.join(", ") || "-"} | ${row.verdict} |`,
  );
}

function controlLines(negativeControl) {
  return negativeControl.entries.map(
    (entry) =>
      `- ${entry.damage} on ${entry.id}: ${describe(entry.observed)} (${entry.red ? "red at the right place" : "NOT red"})`,
  );
}

function cancelPointText(at) {
  // Only a cancel job that left no result has no cancel point: where it stopped is unknown.
  if (at === undefined) return "unknown, the job left no result";
  const late = `${String(at.startedAfterCancel ?? 0)} documents and ${String(at.embeddingsAfterCancel ?? 0)} embedding requests`;
  const where =
    at.settled === null
      ? "no end of the cancelled run"
      : `${String(at.settled)} of ${String(at.corpus)} documents`;
  return `${where}, then ${late} started after the cancel`;
}

// A resumed state with a side that has no result or no pod counts (see resumedState).
function notComparable(cancelResume) {
  return [cancelResume.statusEqual, cancelResume.countsEqual].includes(null);
}

function resumedSameText(cancelResume) {
  if (notComparable(cancelResume)) return "not comparable";
  return String(
    cancelResume.statusEqual === true &&
      cancelResume.countsEqual === true &&
      (cancelResume.differsFromUninterrupted ?? []).length === 0,
  );
}

// `null`: the all-documents job left no result, so nothing was compared with the single jobs.
function differsText(differsFromSingle) {
  if (differsFromSingle === null) return "not comparable";
  return (differsFromSingle ?? []).join(", ") || "none";
}

function wholeCorpusLines({ allDocuments, cancelResume }) {
  const resumedSame = resumedSameText(cancelResume);
  const where = cancelPointText(cancelResume.cancelledAt);
  const problems = cancelResume.problems ?? [];
  const named = problems.length > 0 ? ` (${problems.join(", ")})` : "";
  return [
    `- All documents in one job: ${allDocuments.status}; differs from single jobs: ${differsText(allDocuments.differsFromSingle)}`,
    `- Cancelled in the middle and resumed: ${cancelResume.status}${named}; settled when the cancelled run ended: ${where}; same state as uninterrupted: ${resumedSame}`,
  ];
}

// `cancelStep`: the line always says where the cancel landed, unknown for a job without a result.
function partialJobLine(label, job, cancelStep = false) {
  if (job === null || job === undefined) return [];
  const problems = job.problems.join(", ") || "none";
  const at = cancelStep ? `; cancelled at ${cancelPointText(job.cancelledAt)}` : "";
  return [`${label} (not counted): ${job.status}; problems: ${problems}${at}`, ""];
}

function failedMarkdown(result) {
  const head = `# Document corpus lab\n\nBench failure: ${result.benchFailure.reason}\n\nExit code: ${String(result.exitCode)}\n`;
  const rows = result.partialDocuments ?? [];
  const jobLines = [
    partialJobLine("All documents in one job", result.partialAllDocuments),
    partialJobLine("Cancelled in the middle and resumed", result.partialCancelResume, true),
  ].flat();
  if (rows.length === 0 && jobLines.length === 0) return head;
  return [
    head,
    ...jobLines,
    "## Documents observed before the failure (not counted)",
    "",
    ...DOCUMENT_HEADER,
    ...documentLines(rows),
    "",
  ].join("\n");
}

function uncoveredNote(result) {
  const uncovered = (result.uncoveredProperties ?? []).map((item) => item.property);
  if (uncovered.length === 0) return "";
  return `Required properties not covered by any document: ${uncovered.join(", ")}. `;
}

// A finished run the lab still voids (a negative control that is not red): said at the top, and every
// table marked, like the rows of a run that failed.
function voidedLines(result) {
  const failure = result.benchFailure ?? null;
  if (failure === null) return [];
  return [`Bench failure: ${failure.reason}. This result does not count.`, ""];
}

/** The Markdown report for the pull request: property by result, then every document. */
export function toMarkdown(result) {
  if (result.documents === undefined) return failedMarkdown(result);
  const { summary } = result;
  const counted = (result.benchFailure ?? null) === null ? "" : " (not counted)";
  return [
    "# Document corpus lab",
    "",
    ...voidedLines(result),
    `Corpus digest \`${result.corpusDigest}\`, ${String(result.corpusEntries)} entries. Setup: ${result.setup.summary}.`,
    "",
    `## Property by result${counted}`,
    "",
    "| Property | Documents | As expected | Findings | Undecided |",
    "| --- | --- | --- | --- | --- |",
    ...propertyRows(result.documents, result.uncoveredProperties),
    "",
    `## Documents${counted}`,
    "",
    ...DOCUMENT_HEADER,
    ...documentLines(result.documents),
    "",
    `## Whole corpus${counted}`,
    "",
    ...wholeCorpusLines(result),
    "",
    "## Negative control",
    "",
    ...controlLines(result.negativeControl),
    "",
    `Summary: ${String(summary["as-expected"])} as expected, ${String(summary.finding)} findings, ${String(summary.undecided)} undecided (not counted as green). ${uncoveredNote(result)}Exit code ${String(result.exitCode)}.`,
    "",
  ].join("\n");
}

/** The result without the fields that may differ between two healthy runs. */
export function stableProjection(value) {
  if (Array.isArray(value)) return value.map(stableProjection);
  if (typeof value !== "object" || value === null) return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (!VOLATILE_KEYS.has(key)) out[key] = stableProjection(value[key]);
  }
  return out;
}

function diffInto(left, right, path, out) {
  if (JSON.stringify(left) === JSON.stringify(right)) return;
  const bothObjects =
    typeof left === "object" && left !== null && typeof right === "object" && right !== null;
  if (!bothObjects) {
    out.push(path || "(root)");
    return;
  }
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    diffInto(left[key], right[key], path === "" ? key : `${path}.${key}`, out);
  }
}

/** Every field path on which two results differ, durations and memory left out. */
export function compareResults(left, right) {
  const out = [];
  diffInto(stableProjection(left), stableProjection(right), "", out);
  return out;
}
