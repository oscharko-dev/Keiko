#!/usr/bin/env node
// Document corpus lab (#4836): indexes a fixed list of real public documents through the product's
// own indexing and shows which ones fail, hang, crash, grow without limit or report a wrong cause.
//
//   npm run lab:document-corpus -- download [--lab-dir <dir>]
//   npm run lab:document-corpus -- run [--lab-dir <dir>] [--keep-stores]
//   npm run lab:document-corpus -- compare <result-a.json> <result-b.json>
//
// `download` fetches the pinned documents into `<lab-dir>/cache` (default
// `.keiko-lab/document-corpus-lab`, ignored by Git). `run` reads only that cache, never the network,
// and writes `result.json` and `result.md` into a new folder under `<lab-dir>/runs/`. It needs
// `npm run build:packages` first. `compare` checks that two runs gave the same result.
//
// Exit codes: 0 as expected; 1 at least one finding (or two runs differ); 2 the lab itself failed and
// the result does not count. Details: docs/qa/document-corpus-lab.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CorpusError, loadCorpus } from "./corpus.mjs";
import { downloadCorpus } from "./download.mjs";
import {
  INHERITED_ENVIRONMENT,
  MEMORY_LIMIT_BYTES,
  NO_PROGRESS_LIMIT_MS,
  STORE_PROGRESS_LIMIT_BYTES,
} from "./job-runner.mjs";
import {
  buildResult,
  compareResults,
  EXIT_BENCH_FAILURE,
  EXIT_FINDINGS,
  EXIT_OK,
  failedResult,
  toMarkdown,
} from "./result.mjs";
import { BenchFailure, runCorpus } from "./runner.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "..", "..", "..");
export const CORPUS_PATH = join(here, "corpus.json");
export const DEFAULT_LAB_DIR = join(REPO_ROOT, ".keiko-lab", "document-corpus-lab");

export const SETUP = Object.freeze({
  summary:
    "default parser registry, progressive PDF extractor, default large-document policy (from the same runtime entry the server imports) and discovered extraction capabilities as composed by local-knowledge-handlers.ts, every composed export checked before any job; differences: the server's operator variables (large-document threshold, discovery limits, contextual retrieval) not applied, OCR off (nullOcrAdapter), deterministic local embedding (scriptedAdapter with an array batch port like the server's), store encrypted with a fixed lab key instead of the vault key and opened without a log sink, no vector index options (retrieval only), no abandoned-job recovery on open, no audit sink, log sink only as heartbeat, no embedding preflight cache scope, id source or search-model reader (it only decides whether a pod answers questions while it is indexed), resume as resume: true on a reopened store without the server's resume-job selection, global fetch refused, minimal environment, one non-recursive folder source holding copies named <id>.<extension>, its real path checked against the server's deny list before each job, a hit being a lab failure, but not against its rule for Keiko's own installation and data folders, and the server's pre-run rewrite of the stored root to its real path not done, a pod created with the lab's fingerprinted embedding identity, a fixed id and storage reference and no audit sink instead of the server's provisional identity, so the preflight identity adoption is not exercised",
  parserRegistry: "createDefaultParserRegistry",
  progressiveExtractors: "createProgressivePdfExtractor",
  largeDocumentPolicy: "DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY",
  ocr: "off",
  embedding: "scriptedAdapter with requestBatch",
  storeProtection: "encrypted-key-provider with a fixed lab key",
  auditSink: "none",
  logSink: "heartbeat only",
  resume: "resume: true on a reopened store",
  network: "global fetch refused",
  operatorVariables: "not applied",
  environment: INHERITED_ENVIRONMENT,
  source: "one folder source, recursive: false, over copies named <id>.<extension>",
  sourceRoot:
    "real path checked against the deny list before each job, not against the installation and data folders; stored root not rewritten",
  pod: "fixed id, lab embedding identity with fingerprint, no audit sink",
  memoryLimitBytes: MEMORY_LIMIT_BYTES,
  noProgressLimitMs: NO_PROGRESS_LIMIT_MS,
  storeProgressLimitBytes: STORE_PROGRESS_LIMIT_BYTES,
});

/** Parses the arguments; returns the command or an error line. */
function readOptions(rest) {
  const options = { labDir: DEFAULT_LAB_DIR, keepStores: false, files: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--lab-dir") {
      // An option or an empty word is no folder: taking it would drop that option and run elsewhere.
      const folder = rest[index + 1];
      if (folder === undefined || folder === "" || folder.startsWith("--"))
        return { error: "--lab-dir needs a folder" };
      options.labDir = resolve(folder);
      index += 1;
    } else if (arg === "--keep-stores") options.keepStores = true;
    else if (arg.startsWith("--")) return { error: `unknown option ${arg}` };
    else options.files.push(arg);
  }
  return options;
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = readOptions(rest);
  if (options.error !== undefined) return options;
  if (!["download", "run", "compare"].includes(command))
    return { error: "command must be download, run or compare" };
  if (command === "compare" && options.files.length !== 2)
    return { error: "compare needs two result files" };
  if (command !== "compare" && options.files.length > 0)
    return { error: `unexpected argument ${options.files[0]}` };
  return { command, ...options };
}

// Every built entry the lab and its jobs import.
const PRODUCT_ENTRIES = Object.freeze([
  "@oscharko-dev/keiko-local-knowledge",
  "@oscharko-dev/keiko-local-knowledge/testing",
  "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document",
  "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy",
  "@oscharko-dev/keiko-workspace",
  "@oscharko-dev/keiko-workspace/internal/fs",
]);

/** True when every product entry the lab and its jobs import has been built. */
export function productBuilt(resolveImpl = (name) => import.meta.resolve(name)) {
  try {
    return PRODUCT_ENTRIES.every((name) => existsSync(fileURLToPath(resolveImpl(name))));
  } catch {
    return false;
  }
}

function loadCorpusOrNull(log, corpusPath) {
  try {
    return loadCorpus(corpusPath);
  } catch (error) {
    if (!(error instanceof CorpusError)) throw error;
    for (const problem of error.problems) log(`FAIL corpus: ${problem}`);
    return null;
  }
}

// The list a run uses, or why it has none: invalid (each problem logged) or not readable at all.
function readRunCorpus(log, corpusPath) {
  try {
    const corpus = loadCorpusOrNull(log, corpusPath);
    return { corpus, reason: "the corpus list is invalid" };
  } catch (error) {
    return { corpus: null, reason: `the corpus list cannot be read: ${labErrorName(error)}` };
  }
}

function labErrorName(error) {
  return error instanceof Error ? error.name : "non-error-throw";
}

export async function commandDownload(options) {
  try {
    return await downloadInto(options);
  } catch (error) {
    // Any unplanned error is a lab failure (exit code 2), named without its message.
    (options.log ?? console.log)(`FAIL download: lab error ${labErrorName(error)}`);
    return EXIT_BENCH_FAILURE;
  }
}

async function downloadInto({ labDir, corpusPath = CORPUS_PATH, fetchImpl, log = console.log }) {
  const corpus = loadCorpusOrNull(log, corpusPath);
  if (corpus === null) return EXIT_BENCH_FAILURE;
  const report = await downloadCorpus(corpus, { cacheDir: join(labDir, "cache"), fetchImpl, log });
  mkdirSync(labDir, { recursive: true });
  writeFileSync(
    join(labDir, "download-report.json"),
    `${JSON.stringify({ corpusDigest: corpus.digest, report }, null, 2)}\n`,
  );
  const missing = report.filter((item) => item.status !== "cached" && item.status !== "downloaded");
  log(
    `${missing.length === 0 ? "PASS" : "FAIL"} download: ${String(report.length - missing.length)} of ${String(report.length)} documents verified in the cache`,
  );
  return missing.length === 0 ? EXIT_OK : EXIT_FINDINGS;
}

function writeResult(runDir, result, log) {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(join(runDir, "result.md"), toMarkdown(result));
  // Undecided entries and uncovered required properties are on the line itself: a PASS never hides
  // them.
  const undecided = result.summary?.undecided ?? 0;
  const uncovered = (result.uncoveredProperties ?? []).map((item) => item.property);
  const open = [
    undecided > 0 ? `, ${String(undecided)} undecided (not counted as green)` : "",
    uncovered.length > 0 ? `, required properties not covered: ${uncovered.join(", ")}` : "",
  ].join("");
  log(
    `${result.exitCode === EXIT_OK ? "PASS" : "FAIL"} run: exit code ${String(result.exitCode)}${open}; result in ${join(runDir, "result.json")}`,
  );
  return result.exitCode;
}

/**
 * Why the download refused each document it did not store, from the lab's download report; empty
 * when there is none or it belongs to another list.
 */
export function readDownloadStatus(labDir, corpus) {
  const path = join(labDir, "download-report.json");
  if (!existsSync(path)) return new Map();
  try {
    const { corpusDigest, report } = JSON.parse(readFileSync(path, "utf8"));
    if (corpusDigest !== corpus.digest || !Array.isArray(report)) return new Map();
    const refused = report.filter(
      (item) => item.status !== "cached" && item.status !== "downloaded",
    );
    return new Map(refused.map((item) => [item.id, item.status]));
  } catch {
    return new Map();
  }
}

export async function commandRun(options) {
  try {
    return await runInto(options);
  } catch (error) {
    // Loading the list or writing the result failed (an unreadable list, a full disk, a lab folder
    // that is a file): a lab failure with exit code 2, named without its message.
    (options.log ?? console.log)(`FAIL run: lab error ${labErrorName(error)}`);
    return EXIT_BENCH_FAILURE;
  }
}

async function runInto(options) {
  const {
    labDir,
    keepStores,
    corpusPath = CORPUS_PATH,
    log = console.log,
    runId = new Date().toISOString().replaceAll(/[:.]/g, "-"),
  } = options;
  const runDir = join(labDir, "runs", runId);
  const { corpus, reason } = readRunCorpus(log, corpusPath);
  if (corpus === null) {
    // Every run writes its folder, an invalid or unreadable list included.
    return writeResult(runDir, failedResult({ corpus, setup: SETUP, runId, reason }), log);
  }
  if (!(options.productBuilt ?? productBuilt)()) {
    return writeResult(
      runDir,
      failedResult({
        corpus,
        setup: SETUP,
        runId,
        reason: "the product is not built; run npm run build:packages",
      }),
      log,
    );
  }
  try {
    const run = await runCorpus(corpus, {
      cacheDir: join(labDir, "cache"),
      runDir,
      keepStores,
      log,
      downloadStatus: readDownloadStatus(labDir, corpus),
      ...options.runOptions,
    });
    return writeResult(runDir, buildResult({ corpus, run, setup: SETUP, runId }), log);
  } catch (error) {
    // An unplanned error is a lab failure too: exit code 2 and a result, named without its message.
    const failure =
      error instanceof BenchFailure
        ? { reason: error.reason, partial: error.partial }
        : { reason: `lab error ${labErrorName(error)}` };
    return writeResult(runDir, failedResult({ corpus, setup: SETUP, runId, ...failure }), log);
  }
}

export function commandCompare({ files, log = console.log }) {
  let left;
  let right;
  try {
    [left, right] = files.map((file) => JSON.parse(readFileSync(file, "utf8")));
  } catch {
    log("FAIL compare: a result file could not be read");
    return EXIT_BENCH_FAILURE;
  }
  if ([left, right].some((result) => result?.benchFailure !== null)) {
    log("FAIL compare: a run whose result does not count cannot confirm another");
    return EXIT_BENCH_FAILURE;
  }
  const differences = compareResults(left, right);
  for (const path of differences) log(`FAIL compare: results differ at ${path}`);
  if (differences.length === 0) log("PASS compare: both runs gave the same result");
  return differences.length === 0 ? EXIT_OK : EXIT_FINDINGS;
}

export async function main(argv, log = console.log) {
  const parsed = parseArgs(argv);
  if (parsed.error !== undefined) {
    log(`FAIL ${parsed.error}`);
    return EXIT_BENCH_FAILURE;
  }
  if (parsed.command === "download") return await commandDownload({ ...parsed, log });
  if (parsed.command === "run") return await commandRun({ ...parsed, log });
  return commandCompare({ ...parsed, log });
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
