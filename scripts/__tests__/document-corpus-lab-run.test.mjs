// Document corpus lab (#4836): the run, on documents generated inside the test. Real measured child
// processes index them through the product; small child scripts written here stand for a crash, a
// runaway and a job that cannot set itself up, and fake children for a hang. Needs
// `npm run build:packages`.
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";

import * as lk from "@oscharko-dev/keiko-local-knowledge";
import * as testing from "@oscharko-dev/keiko-local-knowledge/testing";

import { afterAll, describe, expect, it, vi } from "vitest";

import { fileNameFor } from "../testing/document-corpus-lab/corpus.mjs";
import {
  COMPOSED_EXPORTS,
  LAB_IO_EXIT,
  afterJob,
  checkedProduct,
  indexingOptions,
  loadProduct,
  missingExports,
  NETWORK_REFUSED_MESSAGE,
  labEmbeddingAdapter,
  labStoreOptions,
  refuseNetwork,
  podCounts,
  readStep,
  runOnce,
  throttledHeartbeat,
} from "../testing/document-corpus-lab/job-child.mjs";
import {
  childEnvironment,
  classifyExit,
  spawnJob,
  STORE_PROGRESS_LIMIT_BYTES,
  storeBytes,
  watchdogStopped,
} from "../testing/document-corpus-lab/job-runner.mjs";
import {
  NEGATIVE_CONTROL_CAUSE,
  truncatePdf,
} from "../testing/document-corpus-lab/negative-control.mjs";
import {
  buildResult,
  EXIT_FINDINGS,
  failedResult,
  toMarkdown,
} from "../testing/document-corpus-lab/result.mjs";
import {
  BenchFailure,
  checkAvailability,
  expectedJobStatus,
  jobStatusProblems,
  observeSingle,
  runCorpus,
  runJob,
  loadDenyCheck,
} from "../testing/document-corpus-lab/runner.mjs";
import {
  buildDocx,
  buildTextPdf,
  proseLines,
} from "../testing/document-corpus-lab/test-documents.mjs";

const roots = [];

function freshDir(prefix) {
  const root = mkdtempSync(join(tmpdir(), `document-corpus-lab-${prefix}-`));
  roots.push(root);
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function cacheEntry(cacheDir, id, extension, bytes, expected) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(join(cacheDir, sha256), bytes);
  return {
    id,
    url: `https://example.test/${id}.${extension}`,
    sha256,
    sizeBytes: bytes.length,
    properties: ["plain-text-pdf"],
    expected,
  };
}

// The two Word documents are long enough to fill the product's shared embedding window (the lab's
// adapter has the server's array batch port), so the cancel lands after some documents settled and
// before the others, as with real documents. Short documents alone settle in one final flush.
const LONG = 9000;

function generatedCorpus(cacheDir) {
  const documents = [];
  for (let index = 0; index < 6; index += 1) {
    const bytes =
      index === 5
        ? truncatePdf(buildTextPdf(proseLines("broken")))
        : buildTextPdf(proseLines(`topic ${String(index)}`));
    const expected =
      index === 5 ? { outcome: "failed", cause: NEGATIVE_CONTROL_CAUSE } : { outcome: "indexed" };
    documents.push(cacheEntry(cacheDir, `pdf-${String(index)}`, "pdf", bytes, expected));
  }
  documents.push(
    cacheEntry(cacheDir, "word-0", "docx", buildDocx(proseLines("word", LONG)), {
      outcome: "indexed",
    }),
  );
  documents.push(
    cacheEntry(cacheDir, "word-1", "docx", buildDocx(proseLines("more words", LONG)), {
      outcome: "undecided",
    }),
  );
  documents.push(
    cacheEntry(
      cacheDir,
      "pdf-protected",
      "pdf",
      buildTextPdf(proseLines("locked"), { passwordProtected: true }),
      { outcome: "failed", cause: "DISCOVERY_FAILED:ENCRYPTED_DOCUMENT" },
    ),
  );
  return { digest: "g".repeat(64), documents };
}

// What the real job child sends right before it calls the product: the lab's own setup is done.
const STARTED = 'await new Promise((done) => process.send({ type: "indexing" }, done));\n';

function childScript(dir, name, body) {
  const path = join(dir, `${name}.mjs`);
  writeFileSync(path, body);
  return path;
}

describe("document corpus lab: run on generated documents", () => {
  it("indexes, fails with the right cause, compares batch and resume, and keeps the network shut", async () => {
    const root = freshDir("corpus");
    const cacheDir = join(root, "cache");
    mkdirSync(cacheDir);
    const corpus = generatedCorpus(cacheDir);
    const realFetch = globalThis.fetch;
    let parentFetches = 0;
    globalThis.fetch = () => {
      parentFetches += 1;
      throw new Error("the run must not reach the network");
    };
    let run;
    try {
      run = await runCorpus(corpus, { cacheDir, runDir: join(root, "run"), log: () => undefined });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(parentFetches).toBe(0);
    const observed = Object.fromEntries([...run.records].map(([id, rec]) => [id, rec.observed]));
    expect(observed["pdf-0"]).toMatchObject({ outcome: "indexed", jobStatus: "succeeded" });
    expect(observed["pdf-0"].vectors).toBeGreaterThan(0);
    expect(observed["pdf-5"]).toMatchObject({ outcome: "failed", cause: NEGATIVE_CONTROL_CAUSE });
    expect(observed["pdf-protected"]).toMatchObject({
      outcome: "failed",
      cause: "DISCOVERY_FAILED:ENCRYPTED_DOCUMENT",
    });
    expect(observed["word-0"].outcome).toBe("indexed");
    expect([...run.records.values()].every((rec) => rec.problems.length === 0)).toBe(true);
    expect(run.allDocuments.differsFromSingle).toEqual([]);
    expect(run.cancelResume.job.result.cancelled.abortSent).toBe(true);
    expect(run.cancelResume).toMatchObject({
      midway: true,
      statusEqual: true,
      countsEqual: true,
      differsFromUninterrupted: [],
    });
    expect(run.negativeControl.ok).toBe(true);
    const result = buildResult({ corpus, run, setup: { summary: "test" }, runId: "t" });
    expect(result.summary).toEqual({ "as-expected": 8, finding: 0, undecided: 1 });
    expect(result.exitCode).toBe(0);
    expect(JSON.stringify(result)).not.toContain("ferry leaves");
    expect(existsSync(join(root, "run", "jobs", "single-pdf-0", "store"))).toBe(false);
  }, 600_000);
});

describe("document corpus lab: measured job process", () => {
  const dir = freshDir("children");

  it("classifies a crash, a runaway and a job that cannot set itself up", async () => {
    const crash = childScript(dir, "crash", `${STARTED}process.exit(7);\n`);
    const early = childScript(dir, "early", "process.exit(7);\n");
    const labIo = childScript(
      dir,
      "lab-io",
      'await new Promise((done) => process.send({ type: "lab-io" }, done));\nprocess.exit(74);\n',
    );
    const quiet74 = childScript(dir, "quiet-74", `${STARTED}process.exit(74);\n`);
    const runaway = childScript(
      dir,
      "runaway",
      `${STARTED}const keep = []; setInterval(() => { keep.push(Buffer.alloc(32 * 1024 * 1024, 1)); }, 20);\n`,
    );
    const setup = childScript(
      dir,
      "setup",
      'import { readFileSync, writeFileSync } from "node:fs";\nconst spec = JSON.parse(readFileSync(process.argv[2], "utf8"));\nwriteFileSync(spec.resultPath, JSON.stringify({ benchError: "Error" }));\nprocess.exit(3);\n',
    );
    const spec = { mode: "single", docsDir: dir, storeDir: dir };
    const crashed = await spawnJob(spec, { jobDir: join(dir, "j-crash"), childPath: crash });
    expect(crashed).toMatchObject({ status: "crash", exitCode: 7 });
    // Ended before it called the product: the lab's own setup failed, never a document's crash.
    const unstarted = await spawnJob(spec, { jobDir: join(dir, "j-early"), childPath: early });
    expect(unstarted.status).toBe("bench-error");
    // Code 74 is the lab's own I/O only when the child said so first.
    const io = await spawnJob(spec, { jobDir: join(dir, "j-lab-io"), childPath: labIo });
    expect(io.status).toBe("bench-error");
    const productExit = await spawnJob(spec, { jobDir: join(dir, "j-74"), childPath: quiet74 });
    expect(productExit).toMatchObject({ status: "crash", exitCode: 74 });
    const missing = await spawnJob(spec, {
      jobDir: join(dir, "j-missing"),
      forkImpl: () => {
        const child = new EventEmitter();
        globalThis.queueMicrotask(() => child.emit("error", new Error("spawn failed")));
        return child;
      },
    });
    expect(missing.status).toBe("bench-error");
    const ran = await spawnJob(spec, {
      jobDir: join(dir, "j-runaway"),
      childPath: runaway,
      memoryLimitBytes: 256 * 1024 * 1024,
    });
    expect(ran.status).toBe("memory-limit");
    expect(ran.peakRssBytes).toBeGreaterThan(256 * 1024 * 1024);
    const broken = await spawnJob(spec, { jobDir: join(dir, "j-setup"), childPath: setup });
    expect(broken.status).toBe("bench-error");
    expect(
      JSON.parse(readFileSync(join(dir, "j-setup", "spec.json"), "utf8")).resultPath,
    ).toContain("result.json");
  }, 120_000);

  it("classifies an exit from its code, its result and the memory marker alone", () => {
    expect(
      classifyExit({
        hung: false,
        code: 0,
        peakRssBytes: 1,
        memoryMarker: false,
        result: {},
        memoryLimitBytes: 10,
      }),
    ).toBe("completed");
    expect(
      classifyExit({
        hung: false,
        code: 0,
        peakRssBytes: null,
        memoryMarker: false,
        result: undefined,
        memoryLimitBytes: 10,
      }),
    ).toBe("crash");
    expect(
      classifyExit({
        hung: false,
        code: 1,
        peakRssBytes: 1,
        memoryMarker: true,
        result: undefined,
        memoryLimitBytes: 10,
      }),
    ).toBe("memory-limit");
    // A clean exit whose peak passed the limit, before the watchdog could stop it, counts too.
    expect(
      classifyExit({
        hung: false,
        code: 0,
        peakRssBytes: 99,
        memoryMarker: false,
        result: {},
        memoryLimitBytes: 10,
      }),
    ).toBe("memory-limit");
    expect(
      classifyExit({
        hung: true,
        code: null,
        peakRssBytes: 99,
        memoryMarker: false,
        result: undefined,
        memoryLimitBytes: 10,
      }),
    ).toBe("hang");
  });

  it("refuses the network inside a job and throttles heartbeats", () => {
    const target = {};
    refuseNetwork(target);
    expect(() => target.fetch("https://example.test")).toThrow(NETWORK_REFUSED_MESSAGE);
    const sent = [];
    let clock = 0;
    const beat = throttledHeartbeat(
      (message) => sent.push(message),
      () => clock,
    );
    beat();
    beat();
    clock = 1500;
    beat();
    expect(sent).toEqual([{ type: "progress" }, { type: "progress" }]);
    // The default clock is monotonic: a wall clock set back cannot silence the heartbeat.
    const wall = vi.spyOn(Date, "now").mockReturnValue(0);
    const real = [];
    const monotonic = throttledHeartbeat((message) => real.push(message));
    monotonic();
    monotonic();
    expect(real).toEqual([{ type: "progress" }]);
    expect(wall).not.toHaveBeenCalled();
    wall.mockRestore();
  });
});

// The cell counts of every document table's lines, header and rows: one count when they are in step.
function documentTableCells(markdown) {
  const counts = new Set();
  let inTable = false;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("| Id |")) inTable = true;
    else if (!line.startsWith("|")) inTable = false;
    if (inTable) counts.add(line.split(" | ").length);
  }
  return [...counts];
}

function stubSpawn(byMode) {
  return async (spec) => byMode[spec.mode](spec);
}

function completed(result) {
  return { status: "completed", result, durationMs: 1, peakRssBytes: 1 };
}

describe("document corpus lab: run edge cases", () => {
  it("reports missing and changed cache files without running them", async () => {
    const cacheDir = freshDir("availability");
    const kept = cacheEntry(cacheDir, "kept", "pdf", Buffer.from("kept"), { outcome: "indexed" });
    const changed = cacheEntry(cacheDir, "changed", "pdf", Buffer.from("changed"), {
      outcome: "indexed",
    });
    writeFileSync(join(cacheDir, changed.sha256), "tampered");
    const gone = { ...kept, id: "gone", sha256: "0".repeat(64) };
    const { available, unavailable } = await checkAvailability(
      { documents: [kept, changed, gone] },
      cacheDir,
    );
    expect(available.map((entry) => entry.id)).toEqual(["kept"]);
    expect(unavailable.map((item) => [item.entry.id, item.outcome])).toEqual([
      ["changed", "checksum-mismatch"],
      ["gone", "not-available"],
    ]);
    await expect(
      runCorpus(
        { documents: [gone] },
        { cacheDir, runDir: join(cacheDir, "run"), log: () => undefined },
      ),
    ).rejects.toThrow(BenchFailure);
  });

  it("observes a job that ended badly, a left-running job, an escape and a missing outcome", () => {
    expect(observeSingle({ status: "hang" }, "a.pdf")).toEqual({
      observed: { outcome: "hang" },
      problems: ["hang"],
    });
    const base = {
      job: { status: "failed", lastErrorCode: null },
      counts: { chunkCount: 0, vectorCount: 0 },
      notRunning: true,
      escaped: null,
    };
    const missing = observeSingle(completed({ ...base, documents: {} }), "a.pdf");
    expect(missing.observed.outcome).toBe("missing");
    expect(missing.problems).toContain("no-document-outcome");
    const jobLevel = observeSingle(
      completed({
        ...base,
        job: { status: "failed", lastErrorCode: "INDEXING_INTERRUPTED" },
        documents: {},
      }),
      "a.pdf",
    );
    expect(jobLevel.observed).toMatchObject({ outcome: "failed", cause: "INDEXING_INTERRUPTED" });
    expect(jobLevel.problems).toContain("interrupted-code-for-in-process-failure");
    const bad = observeSingle(
      completed({
        ...base,
        notRunning: false,
        escaped: "TypeError",
        documents: {
          "(unattributed)": { outcome: "failed", cause: "X" },
          "a.pdf": { outcome: "indexed" },
        },
      }),
      "a.pdf",
    );
    expect(bad.problems).toEqual(["job-left-running", "escaped-throw", "unattributed-event"]);
  });

  it("stops with a lab failure when a job cannot set itself up or the cancel lands too late", async () => {
    const cacheDir = freshDir("stubs");
    const pdf = cacheEntry(cacheDir, "pdf-a", "pdf", buildTextPdf(["a"]), { outcome: "indexed" });
    const docx = cacheEntry(cacheDir, "doc-a", "docx", buildDocx(["a"]), { outcome: "indexed" });
    const ctx = {
      cacheDir,
      runDir: join(cacheDir, "run"),
      spawn: async () => ({ status: "bench-error" }),
      log: () => undefined,
    };
    await expect(runJob(ctx, "x", [{ entry: pdf }])).rejects.toThrow(/the lab failed inside job x/);
    // A job folder the server would refuse to index is the lab's failure before the product runs.
    let spawned = false;
    const denied = {
      ...ctx,
      runDir: join(cacheDir, ".claude", "run"),
      spawn: async () => {
        spawned = true;
        return { status: "bench-error" };
      },
    };
    await expect(runJob(denied, "x", [{ entry: pdf }])).rejects.toThrow(
      /a location the server refuses to index; pass --lab-dir outside it/,
    );
    expect(spawned).toBe(false);
    expect(existsSync(join(cacheDir, ".claude", "run", "jobs", "x", "docs"))).toBe(false);
    // The deny check judges the resolved path, the way the server resolves it: a folder that
    // resolves into a denied location (a substituted drive, a short name) is refused too.
    const resolved = [];
    const viaDrive = {
      ...denied,
      runDir: join(cacheDir, "run-drive"),
      realPath: (path) => {
        resolved.push(path);
        return join(cacheDir, ".claude", "resolved");
      },
    };
    await expect(runJob(viaDrive, "x", [{ entry: pdf }])).rejects.toThrow(
      /a location the server refuses to index/,
    );
    expect(resolved).toEqual([join(cacheDir, "run-drive", "jobs", "x", "docs")]);
    expect(spawned).toBe(false);
    // The deny check is loaded only for a job; a package that cannot be loaded is the lab's failure.
    expect(typeof (await loadDenyCheck())).toBe("function");
    for (const importImpl of [
      async () => {
        throw new Error("ERR_MODULE_NOT_FOUND");
      },
      async () => ({}),
    ]) {
      await expect(loadDenyCheck(importImpl)).rejects.toThrow(
        new BenchFailure("the product is not built; run npm run build:packages"),
      );
    }
    const single = (spec) =>
      completed({
        job: { status: "succeeded", lastErrorCode: null },
        counts: { chunkCount: 1, vectorCount: 1 },
        notRunning: true,
        escaped: null,
        documents: Object.fromEntries(
          [pdf, docx].map((entry) => [fileNameFor(entry), { outcome: "indexed" }]),
        ),
        spec,
      });
    // Every document settled through work already under way when the cancel came.
    const lateCancel = () =>
      completed({
        cancelled: {
          job: {
            status: "cancelled",
            processedDocuments: 2,
            failedDocuments: 0,
            skippedDocuments: 0,
          },
          notRunning: true,
          escaped: null,
          abortSent: true,
          startedAfterAbort: 0,
          settledSeen: 2,
        },
        resumed: { job: { status: "succeeded" }, notRunning: true, escaped: null },
        // The resumed state equals the uninterrupted job: nothing but the cancel point is wrong.
        documents: indexedDocuments([pdf, docx]),
        counts: { chunkCount: 1, vectorCount: 1 },
      });
    await expect(
      runCorpus(
        { documents: [pdf, docx] },
        {
          cacheDir,
          runDir: join(cacheDir, "run2"),
          log: () => undefined,
          spawn: stubSpawn({ single, all: single, "cancel-resume": lateCancel }),
        },
      ),
    ).rejects.toThrow(/did not stop in the middle/);
    const ignored = () => {
      const job = lateCancel();
      job.result.cancelled.job.status = "succeeded";
      return job;
    };
    const run = await runCorpus(
      { documents: [pdf, docx] },
      {
        cacheDir,
        runDir: join(cacheDir, "run3"),
        log: () => undefined,
        spawn: stubSpawn({ single, all: single, "cancel-resume": ignored }),
      },
    );
    expect(run.cancelResume.status).toBe("not-judged");
    expect(run.cancelResume.problems).toEqual(["cancel-not-honoured"]);
    const fatal = () => {
      const job = ignored();
      job.result.cancelled.job.status = "failed";
      job.result.cancelled.job.lastErrorCode = "INDEXING_INTERNAL_ERROR";
      return job;
    };
    const failedRun = await runCorpus(
      { documents: [pdf, docx] },
      {
        cacheDir,
        runDir: join(cacheDir, "run4"),
        log: () => undefined,
        spawn: stubSpawn({ single, all: single, "cancel-resume": fatal }),
      },
    );
    expect(failedRun.cancelResume.problems).toEqual([
      "cancelled-run-failed:INDEXING_INTERNAL_ERROR",
    ]);
    // A fatal failure before half the documents settled: the lab never sent the cancel, yet the
    // failure is still the product's finding, not a lab failure.
    const fatalEarly = () => {
      const job = fatal();
      job.result.cancelled.abortSent = false;
      return job;
    };
    const earlyRun = await runCorpus(
      { documents: [pdf, docx] },
      {
        cacheDir,
        runDir: join(cacheDir, "run5"),
        log: () => undefined,
        spawn: stubSpawn({ single, all: single, "cancel-resume": fatalEarly }),
      },
    );
    expect(earlyRun.cancelResume.problems).toEqual([
      "cancelled-run-failed:INDEXING_INTERNAL_ERROR",
    ]);
    // Work started after the cancel is named next to a fatal failure too.
    const fatalLate = () => {
      const job = fatal();
      job.result.cancelled.startedAfterAbort = 1;
      return job;
    };
    const lateRun = await runCorpus(
      { documents: [pdf, docx] },
      {
        cacheDir,
        runDir: join(cacheDir, "run6"),
        log: () => undefined,
        spawn: stubSpawn({ single, all: single, "cancel-resume": fatalLate }),
      },
    );
    expect(lateRun.cancelResume.problems).toEqual([
      "cancelled-run-failed:INDEXING_INTERNAL_ERROR",
      "cancel-not-honoured",
    ]);
    expect(earlyRun.cancelResume.cancelledAt).toEqual({
      settled: 2,
      corpus: 2,
      startedAfterCancel: 0,
      embeddingsAfterCancel: 0,
    });
  });

  it("turns a damaged entry reported as indexed into an untrustworthy run", async () => {
    const cacheDir = freshDir("control");
    const pdf = cacheEntry(cacheDir, "pdf-a", "pdf", buildTextPdf(["a"]), { outcome: "indexed" });
    const docx = cacheEntry(cacheDir, "doc-a", "docx", buildDocx(["a"]), { outcome: "indexed" });
    const documents = Object.fromEntries(
      [pdf, docx].map((entry) => [fileNameFor(entry), { outcome: "indexed" }]),
    );
    const single = () =>
      completed({
        job: { status: "succeeded", lastErrorCode: null },
        counts: { chunkCount: 1, vectorCount: 1, documentCount: 1 },
        notRunning: true,
        escaped: null,
        documents,
      });
    const cancelResume = () =>
      completed({
        cancelled: {
          job: {
            status: "cancelled",
            processedDocuments: 1,
            failedDocuments: 0,
            skippedDocuments: 0,
          },
          notRunning: true,
          escaped: null,
        },
        resumed: { job: { status: "succeeded" }, notRunning: true, escaped: null },
        documents,
        counts: { chunkCount: 1, vectorCount: 1, documentCount: 1 },
      });
    const run = await runCorpus(
      { documents: [pdf, docx] },
      {
        cacheDir,
        runDir: join(cacheDir, "run"),
        log: () => undefined,
        spawn: stubSpawn({ single, all: single, "cancel-resume": cancelResume }),
      },
    );
    expect(run.negativeControl.ok).toBe(false);
    expect(run.negativeControl.entries.map((entry) => entry.red)).toEqual([false, false]);
    const result = buildResult({
      corpus: { digest: "x", documents: [pdf, docx] },
      run,
      setup: { summary: "s" },
    });
    expect(result.exitCode).toBe(2);
    expect(result.benchFailure.reason).toContain("negative control");
    expect(EXIT_FINDINGS).toBe(1);
  });
});

describe("document corpus lab: progress, exits and environment", () => {
  const dir = freshDir("progress");

  // A clock the test moves by hand, so the no-progress rule is checked without waiting.
  function manualTimers() {
    let clock = 0;
    let nextId = 0;
    const due = new Map();
    return {
      setTimeout: (fn, ms) => {
        nextId += 1;
        due.set(nextId, { fn, at: clock + ms });
        return nextId;
      },
      clearTimeout: (id) => due.delete(id),
      advance(ms) {
        clock += ms;
        for (const [id, timer] of [...due]) {
          if (timer.at > clock) continue;
          due.delete(id);
          timer.fn();
        }
      },
    };
  }

  function fakeChild() {
    const child = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    return child;
  }

  it("counts a growing store as progress and stops a job whose store stays still", async () => {
    const timers = manualTimers();
    const silent = fakeChild();
    const storeDir = join(dir, "store-grows");
    mkdirSync(storeDir, { recursive: true });
    const pending = spawnJob(
      { mode: "single", docsDir: dir, storeDir },
      { jobDir: join(dir, "j-grows"), forkImpl: () => silent, timers, noProgressMs: 1000 },
    );
    silent.emit("message", { type: "indexing" });
    writeFileSync(join(storeDir, "knowledge.sqlite-wal"), "window 1");
    timers.advance(1000);
    expect(silent.killed).toBe(false);
    // Rewritten in place, same size: no progress.
    writeFileSync(join(storeDir, "knowledge.sqlite-wal"), "window 2");
    timers.advance(1000);
    expect(silent.killed).toBe(true);
    silent.emit("close", null);
    expect((await pending).status).toBe("hang");
    expect(storeBytes(join(dir, "absent-store"))).toBeNull();
  });

  it("stops counting store growth as progress past the store limit", async () => {
    const timers = manualTimers();
    const silent = fakeChild();
    let size = 0;
    const pending = spawnJob(
      { mode: "single", docsDir: dir, storeDir: dir },
      {
        jobDir: join(dir, "j-store-runaway"),
        forkImpl: () => silent,
        timers,
        noProgressMs: 1000,
        storeProbe: () => size,
      },
    );
    silent.emit("message", { type: "indexing" });
    size = STORE_PROGRESS_LIMIT_BYTES;
    timers.advance(1000);
    expect(silent.killed).toBe(false);
    size = STORE_PROGRESS_LIMIT_BYTES + 1;
    timers.advance(1000);
    expect(silent.killed).toBe(true);
    silent.emit("close", null);
    expect((await pending).status).toBe("hang");
  });

  it("calls a silent job a hang only once it said it calls the product", async () => {
    const spec = { mode: "single", docsDir: dir, storeDir: dir };
    const timers = manualTimers();
    const started = fakeChild();
    const hung = spawnJob(spec, {
      jobDir: join(dir, "j-hang"),
      forkImpl: () => started,
      timers,
      noProgressMs: 300,
    });
    started.emit("message", { type: "indexing" });
    timers.advance(300);
    started.emit("close", null);
    expect((await hung).status).toBe("hang");
    const unstarted = fakeChild();
    const neverStarted = spawnJob(spec, {
      jobDir: join(dir, "j-unstarted-hang"),
      forkImpl: () => unstarted,
      timers,
      noProgressMs: 300,
    });
    timers.advance(300);
    unstarted.emit("close", null);
    expect((await neverStarted).status).toBe("bench-error");
  });

  it("takes a memory-limit stop only from the watchdog's own last line with this job's budget", () => {
    const line = "peak-rss: resident memory 300 bytes exceeded the budget of 256; stopping\n";
    expect(watchdogStopped(`some output\n${line}`, 256)).toBe(true);
    expect(watchdogStopped(line, 256)).toBe(true);
    // Product text that quotes the marker, another budget, or more output after the line: no stop.
    expect(watchdogStopped("parser: peak-rss: in document text\n", 256)).toBe(false);
    expect(watchdogStopped(line, 512)).toBe(false);
    expect(watchdogStopped(`${line}later output\n`, 256)).toBe(false);
  });

  it("calls a result without its peak memory the lab's failure", async () => {
    const child = fakeChild();
    const jobDir = join(dir, "j-no-peak");
    const pending = spawnJob(
      { mode: "single", docsDir: dir, storeDir: dir },
      { jobDir, forkImpl: () => child, timers: manualTimers() },
    );
    child.emit("message", { type: "indexing" });
    writeFileSync(join(jobDir, "result.json"), JSON.stringify({ mode: "single" }));
    child.emit("message", { type: "done" });
    child.emit("close", 0);
    expect((await pending).status).toBe("bench-error");
  });

  it("keeps a job that reports progress alive past the no-progress limit and stops a silent one", async () => {
    const spec = { mode: "single", docsDir: dir, storeDir: dir };
    const timers = manualTimers();
    const steady = fakeChild();
    const jobDir = join(dir, "j-steady");
    const pending = spawnJob(spec, { jobDir, forkImpl: () => steady, timers, noProgressMs: 1000 });
    steady.emit("message", { type: "indexing" });
    for (let beat = 0; beat < 5; beat += 1) {
      timers.advance(900);
      steady.emit("message", { type: "progress" });
    }
    expect(steady.killed).toBe(false);
    writeFileSync(join(jobDir, "result.json"), JSON.stringify({ mode: "single" }));
    writeFileSync(join(jobDir, "peak-rss.txt"), "1");
    steady.emit("close", 0);
    expect((await pending).status).toBe("completed");

    const silent = fakeChild();
    const quiet = spawnJob(spec, {
      jobDir: join(dir, "j-silent"),
      forkImpl: () => silent,
      timers,
      noProgressMs: 1000,
    });
    silent.emit("message", { type: "indexing" });
    timers.advance(999);
    expect(silent.killed).toBe(false);
    timers.advance(1);
    expect(silent.killed).toBe(true);
    silent.emit("close", null);
    expect((await quiet).status).toBe("hang");
  });

  it("calls exit code 3 a crash unless the child wrote its own setup record", async () => {
    const abort = childScript(dir, "abort", `${STARTED}process.exit(3);\n`);
    const spec = { mode: "single", docsDir: dir, storeDir: dir };
    const job = await spawnJob(spec, { jobDir: join(dir, "j-abort"), childPath: abort });
    expect(job).toMatchObject({ status: "crash", exitCode: 3 });
  }, 60_000);

  it("names a result the job wrote but the lab cannot read as the lab's failure", async () => {
    const child = fakeChild();
    const jobDir = join(dir, "j-unreadable-result");
    mkdirSync(join(jobDir, "result.json"), { recursive: true });
    const pending = spawnJob(
      { mode: "single", docsDir: dir, storeDir: dir },
      { jobDir, forkImpl: () => child, timers: manualTimers() },
    );
    writeFileSync(join(jobDir, "result.json", "x"), "");
    child.emit("message", { type: "indexing" });
    child.emit("message", { type: "done" });
    child.emit("close", 0);
    expect((await pending).status).toBe("bench-error");
    // Without `done`, a clean exit after the start without a result was the product's doing.
    expect(classifyExit({ hung: false, code: 0, result: undefined, started: true })).toBe("crash");
    // Before the product was called, even a memory stop is the lab's own setup.
    expect(classifyExit({ hung: false, code: null, memoryMarker: true, started: false })).toBe(
      "bench-error",
    );
    // The child keeps itself alive, so only silence is a hang: an exit with 13 (a product calling
    // process.exit(13)) is a crash like any other.
    expect(classifyExit({ hung: false, code: 13, result: undefined, peakRssBytes: 1 })).toBe(
      "crash",
    );
    expect(
      classifyExit({ hung: false, code: 0, result: undefined, started: true, done: true }),
    ).toBe("bench-error");
  });

  it("names a file the lab cannot read after the job as the lab's failure", async () => {
    const child = fakeChild();
    const jobDir = join(dir, "j-locked");
    mkdirSync(join(jobDir, "peak-rss.txt"), { recursive: true });
    const pending = spawnJob(
      { mode: "single", docsDir: dir, storeDir: dir },
      { jobDir, forkImpl: () => child, timers: manualTimers() },
    );
    writeFileSync(join(jobDir, "peak-rss.txt", "x"), "");
    child.emit("close", 0);
    expect((await pending).status).toBe("bench-error");
  });

  it("passes only the allowlisted variables to a job", () => {
    const env = childEnvironment("peak.txt", 5, {
      PATH: "p",
      SECRET_TOKEN: "s",
      KEIKO_LOCAL_KNOWLEDGE_TOKENIZER: "qwen3",
      KEIKO_USEARCH_BINARY_PATH: "u",
    });
    expect(env).toEqual({
      PATH: "p",
      KEIKO_USEARCH_BINARY_PATH: "u",
      KEIKO_OS_KEYCHAIN: "off",
      KEIKO_PEAK_RSS_FILE: "peak.txt",
      KEIKO_PEAK_RSS_BUDGET_BYTES: "5",
    });
  });
});

function twoEntryCache(prefix) {
  const cacheDir = freshDir(prefix);
  const pdf = cacheEntry(cacheDir, "pdf-a", "pdf", buildTextPdf(["a"]), { outcome: "indexed" });
  const docx = cacheEntry(cacheDir, "doc-a", "docx", buildDocx(["a"]), { outcome: "indexed" });
  return { cacheDir, pdf, docx, entries: [pdf, docx] };
}

// The documents of an uninterrupted all-documents job over these entries, every one indexed.
function indexedDocuments(entries) {
  return Object.fromEntries(entries.map((entry) => [fileNameFor(entry), { outcome: "indexed" }]));
}

function indexedSingle(entries, extra = {}) {
  return () =>
    completed({
      job: { status: "succeeded", lastErrorCode: null },
      counts: { chunkCount: 1, vectorCount: 1, documentCount: 1 },
      notRunning: true,
      escaped: null,
      documents: indexedDocuments(entries),
      afterJobErrors: [],
      ...extra,
    });
}

// The resumed run of a stub, or none when the store did not reopen.
function resumedStub({ resumed, resumedStatus, resumedCounts, resumeUnreported }) {
  if (resumed === null) return { resumed: null, counts: null };
  return {
    resumed: { job: { status: resumedStatus }, notRunning: true, escaped: null },
    resumeUnreported,
    counts: { chunkCount: 1, vectorCount: 1, documentCount: 1, ...resumedCounts },
  };
}

const CANCEL_STUB_DEFAULTS = {
  status: "cancelled",
  escaped: null,
  errors: [],
  abortSent: true,
  startedAfterAbort: 0,
  embeddingAfterAbort: 0,
  cancelledNotRunning: true,
  resumedStatus: "succeeded",
  resumedCounts: {},
  resumeUnreported: [],
  documents: {},
};

function cancelResumeStub(options) {
  const { settled, status, escaped, errors, abortSent, startedAfterAbort } = {
    ...CANCEL_STUB_DEFAULTS,
    ...options,
  };
  const { embeddingAfterAbort, cancelledNotRunning, documents } = {
    ...CANCEL_STUB_DEFAULTS,
    ...options,
  };
  const settledSeen = options.settledSeen ?? settled;
  return () =>
    completed({
      cancelled: {
        job:
          status === "no-terminal-event"
            ? { status }
            : { status, processedDocuments: settled, failedDocuments: 0, skippedDocuments: 0 },
        notRunning: cancelledNotRunning,
        escaped,
        abortSent,
        startedAfterAbort,
        settledSeen,
        embeddingAfterAbort,
      },
      ...resumedStub({ ...CANCEL_STUB_DEFAULTS, ...options }),
      documents,
      afterJobErrors: errors,
    });
}

// A cancel that settled every document, with a resumed state equal to the uninterrupted job.
function sameState(fixture, extra = {}) {
  return { settled: 2, documents: indexedDocuments(fixture.entries), ...extra };
}

async function runStubbed(fixture, cancelResume, single = indexedSingle(fixture.entries)) {
  return await runCorpus(
    { documents: fixture.entries },
    {
      cacheDir: fixture.cacheDir,
      runDir: join(fixture.cacheDir, `run-${String(Math.random()).slice(2)}`),
      log: () => undefined,
      spawn: stubSpawn({ single, all: single, "cancel-resume": cancelResume }),
    },
  );
}

describe("document corpus lab: cancel and resume judged only in the middle", () => {
  it("refuses only a cancel that settled every document through work under way", async () => {
    const fixture = twoEntryCache("midway");
    await expect(runStubbed(fixture, cancelResumeStub(sameState(fixture)))).rejects.toThrow(
      /did not stop in the middle/,
    );
    // Every other outcome is the product's finding, fail-closed.
    const zero = await runStubbed(fixture, cancelResumeStub({ settled: 0 }));
    expect(zero.cancelResume.problems[0]).toBe("job-counters-inconsistent");
    // Counters past the corpus, or every document settled by the counters but not by the events.
    const overcount = await runStubbed(fixture, cancelResumeStub({ settled: 5 }));
    expect(overcount.cancelResume.problems[0]).toBe("job-counters-inconsistent");
    const unseen = await runStubbed(fixture, cancelResumeStub({ settled: 2, settledSeen: 1 }));
    expect(unseen.cancelResume.problems).toEqual(["job-counters-inconsistent"]);
    // The cancel could not be judged, but a problem of either run is still the product's finding.
    const leftRunning = await runStubbed(
      fixture,
      cancelResumeStub({ settled: 2, cancelledNotRunning: false }),
    );
    expect(leftRunning.cancelResume).toMatchObject({
      status: "not-judged",
      problems: ["job-left-running"],
      cancelledAt: { settled: 2, corpus: 2 },
    });
    // Work started after the cancel is the product's finding wherever the run stopped.
    const lateMidway = await runStubbed(
      fixture,
      cancelResumeStub({ settled: 1, startedAfterAbort: 1 }),
    );
    expect(lateMidway.cancelResume).toMatchObject({
      status: "not-judged",
      problems: ["cancel-not-honoured"],
      cancelledAt: { settled: 1, startedAfterCancel: 1, embeddingsAfterCancel: 0 },
    });
    // A group embedded after the cancel is new work, even with no new document reported.
    const lateGroup = await runStubbed(
      fixture,
      cancelResumeStub({ settled: 2, embeddingAfterAbort: 1 }),
    );
    expect(lateGroup.cancelResume.problems[0]).toBe("cancel-not-honoured");
    const unreached = await runStubbed(
      fixture,
      cancelResumeStub({ settled: 1, status: "succeeded", abortSent: false }),
    );
    expect(unreached.cancelResume.problems[0]).toBe("cancel-not-reached:1");
  });

  it("keeps a failed pod summary of the all-documents job a finding of that job", async () => {
    const fixture = twoEntryCache("no-summary");
    const single = indexedSingle(fixture.entries);
    const run = await runCorpus(
      { documents: fixture.entries },
      {
        cacheDir: fixture.cacheDir,
        runDir: join(fixture.cacheDir, "run-no-summary"),
        log: () => undefined,
        spawn: stubSpawn({
          single,
          all: indexedSingle(fixture.entries, {
            counts: null,
            afterJobErrors: ["pod-summary:Error"],
          }),
          "cancel-resume": cancelResumeStub({ settled: 1 }),
        }),
      },
    );
    expect(run.allDocuments.problems).toContain("after-job-error:pod-summary:Error");
    // Counts nobody could read are not comparable, never a difference.
    expect(run.cancelResume.countsEqual).toBeNull();
    expect(run.cancelResume.statusEqual).toBe(true);
  });

  it("leaves the resumed state not comparable when the all-documents job has no result", async () => {
    const fixture = twoEntryCache("no-baseline");
    const run = await runCorpus(
      { documents: fixture.entries },
      {
        cacheDir: fixture.cacheDir,
        runDir: join(fixture.cacheDir, "run-no-baseline"),
        log: () => undefined,
        spawn: stubSpawn({
          single: indexedSingle(fixture.entries),
          all: () => ({ status: "crash" }),
          "cancel-resume": cancelResumeStub(sameState(fixture, { settled: 1 })),
        }),
      },
    );
    expect(run.allDocuments.problems).toEqual(["crash"]);
    // Nothing was compared with the single jobs, so no difference is claimed.
    expect(run.allDocuments.differsFromSingle).toBeNull();
    expect(run.cancelResume).toMatchObject({
      status: "succeeded",
      problems: [],
      statusEqual: null,
      countsEqual: null,
      differsFromUninterrupted: null,
    });
    const result = buildResult({
      corpus: { digest: "x", documents: fixture.entries },
      run,
      setup: { summary: "s" },
    });
    expect(result.batchFindings).toEqual([
      "all-documents-invariant",
      "cancel-resume-not-comparable",
    ]);
    expect(toMarkdown(result)).toContain("same state as uninterrupted: not comparable");
    expect(toMarkdown(result)).toContain(
      "All documents in one job: crash; differs from single jobs: not comparable",
    );
    expect(documentTableCells(toMarkdown(result))).toHaveLength(1);
    // An all-documents job without an end, or a resumed run without one, is not comparable either.
    for (const [all, resumedStatus] of [
      // Without an end the job reached no document: nothing was measured against the single jobs.
      [
        indexedSingle(fixture.entries, { job: { status: "no-terminal-event" }, documents: {} }),
        "succeeded",
      ],
      [indexedSingle(fixture.entries), "no-terminal-event"],
    ]) {
      const noEnd = await runCorpus(
        { documents: fixture.entries },
        {
          cacheDir: fixture.cacheDir,
          runDir: join(fixture.cacheDir, `run-no-end-${resumedStatus}`),
          log: () => undefined,
          spawn: stubSpawn({
            single: indexedSingle(fixture.entries),
            all,
            "cancel-resume": cancelResumeStub(sameState(fixture, { settled: 1, resumedStatus })),
          }),
        },
      );
      expect(noEnd.cancelResume).toMatchObject({
        statusEqual: null,
        countsEqual: null,
        differsFromUninterrupted: null,
      });
      expect(noEnd.allDocuments.differsFromSingle).toEqual(
        resumedStatus === "succeeded" ? null : [],
      );
    }
    // A single job without an end measured nothing either: no difference is claimed for it.
    const singleNoEnd = await runCorpus(
      { documents: fixture.entries },
      {
        cacheDir: fixture.cacheDir,
        runDir: join(fixture.cacheDir, "run-single-no-end"),
        log: () => undefined,
        spawn: stubSpawn({
          single: indexedSingle(fixture.entries, {
            job: { status: "no-terminal-event" },
            documents: {},
          }),
          all: indexedSingle(fixture.entries),
          "cancel-resume": cancelResumeStub(sameState(fixture, { settled: 1 })),
        }),
      },
    );
    expect(singleNoEnd.allDocuments.differsFromSingle).toEqual([]);
  });

  it("names a cancel ignored to the end and a cancel never sent as the product's findings", async () => {
    const fixture = twoEntryCache("breach");
    const pastEnd = await runStubbed(
      fixture,
      cancelResumeStub({ settled: 2, startedAfterAbort: 1 }),
    );
    expect(pastEnd.cancelResume).toMatchObject({
      status: "not-judged",
      problems: ["cancel-not-honoured"],
      cancelledAt: { settled: 2, corpus: 2 },
    });
    // A broken cancel does not hide a resumed state that lost documents.
    expect(pastEnd.cancelResume.differsFromUninterrupted).toEqual(["pdf-a", "doc-a"]);
    const unasked = await runStubbed(fixture, cancelResumeStub({ settled: 1, abortSent: false }));
    expect(unasked.cancelResume.problems).toEqual(["cancelled-without-cancel"]);
    // Every document settled, but only through work already under way: the lab could not test.
    await expect(runStubbed(fixture, cancelResumeStub(sameState(fixture)))).rejects.toThrow(
      /did not stop in the middle/,
    );
    // Not in the middle, but the resumed state lost documents: the product's finding all the same.
    const lost = await runStubbed(fixture, cancelResumeStub({ settled: 2 }));
    expect(lost.cancelResume).toMatchObject({ status: "not-judged", problems: [] });
    expect(lost.cancelResume.differsFromUninterrupted).toEqual(["pdf-a", "doc-a"]);
    const lostResult = buildResult({
      corpus: { digest: "x", documents: fixture.entries },
      run: lost,
      setup: { summary: "s" },
    });
    expect(lostResult.batchFindings).toContain("cancel-resume-document-differs");
    // Work after the cancel is named even when the cancelled run never ended.
    const noEnd = await runStubbed(
      fixture,
      cancelResumeStub({ settled: 1, status: "no-terminal-event", startedAfterAbort: 1 }),
    );
    expect(noEnd.cancelResume.problems).toEqual([
      "cancel-not-honoured",
      "job-without-end",
      "cancelled-run-without-end",
    ]);
    expect(noEnd.cancelResume.cancelledAt).toMatchObject({ settled: null, startedAfterCancel: 1 });
    expect(noEnd.cancelResume.differsFromUninterrupted).toEqual(["pdf-a", "doc-a"]);
    // The lab never cancels the resumed run.
    const resumedCancelled = await runStubbed(
      fixture,
      cancelResumeStub(sameState(fixture, { settled: 1, resumedStatus: "cancelled" })),
    );
    expect(resumedCancelled.cancelResume.problems).toContain("cancelled-without-cancel");
  });

  it("records a cancelled run without an end and a failed reopen as findings, not lab failures", async () => {
    const fixture = twoEntryCache("no-end");
    const noEnd = await runStubbed(
      fixture,
      cancelResumeStub({ settled: 1, status: "no-terminal-event", escaped: "TypeError" }),
    );
    expect(noEnd.cancelResume).toMatchObject({
      status: "not-judged",
      problems: ["escaped-throw", "job-without-end", "cancelled-run-without-end"],
    });
    // A cancel ignored to the end is named even when the resume never came.
    const ignoredNoReopen = await runStubbed(
      fixture,
      cancelResumeStub({ settled: 2, status: "succeeded", resumed: null }),
    );
    expect(ignoredNoReopen.cancelResume.problems).toEqual([
      "cancel-not-honoured",
      "resume-not-reached",
    ]);
    const noReopen = await runStubbed(
      fixture,
      cancelResumeStub({ settled: 1, resumed: null, errors: ["store-reopen:SqliteError"] }),
    );
    expect(noReopen.cancelResume.problems).toEqual([
      "after-job-error:store-reopen:SqliteError",
      "resume-not-reached",
    ]);
    const result = buildResult({
      corpus: { digest: "x", documents: fixture.entries },
      run: noReopen,
      setup: { summary: "s" },
    });
    expect(result.batchFindings).toContain("cancel-resume-invariant");
    // No resumed run, no state to compare: not comparable, never a claimed difference.
    expect(result.batchFindings).toContain("cancel-resume-not-comparable");
    expect(toMarkdown(result)).toContain("same state as uninterrupted: not comparable");
    // A cancel job that left no result: where it stopped is unknown, its state not comparable.
    const crashed = await runStubbed(fixture, () => ({ status: "crash" }));
    expect(crashed.cancelResume).toMatchObject({ status: "crash", statusEqual: null });
    const crashedText = toMarkdown(
      buildResult({
        corpus: { digest: "x", documents: fixture.entries },
        run: crashed,
        setup: { summary: "s" },
      }),
    );
    expect(crashedText).toContain("unknown, the job left no result");
    expect(crashedText).toContain("same state as uninterrupted: not comparable");
  });

  it("names every problem of both runs next to a broken cancel", async () => {
    const fixture = twoEntryCache("breach-all");
    const breach = await runStubbed(
      fixture,
      cancelResumeStub({
        settled: 2,
        status: "succeeded",
        abortSent: false,
        resumedStatus: "no-terminal-event",
        documents: { "(unattributed)": { outcome: "indexed", chunks: 1, vectors: 1 } },
      }),
    );
    expect(breach.cancelResume.problems).toEqual([
      "cancel-not-reached:1",
      "job-without-end",
      "unattributed-event",
    ]);
  });
});

describe("document corpus lab: after-job failures, attribution and partial results", () => {
  it("names a failure after the job as a finding of that job", () => {
    const job = completed({
      job: { status: "succeeded", lastErrorCode: null },
      counts: null,
      notRunning: null,
      escaped: null,
      documents: { "a.pdf": { outcome: "indexed", chunks: 1, vectors: 1 } },
      afterJobErrors: ["find-resumable-job:SqliteError", "pod-summary:SqliteError"],
    });
    const { observed, problems } = observeSingle(job, "a.pdf");
    expect(observed).toMatchObject({ outcome: "indexed", chunks: null, vectors: null });
    expect(problems).toEqual([
      "after-job-error:find-resumable-job:SqliteError",
      "after-job-error:pod-summary:SqliteError",
    ]);
  });

  it("counts the negative control red only when the damaged document itself is named", async () => {
    const fixture = twoEntryCache("attribution");
    const damaged = (spec) =>
      spec.docsDir.includes("negative-control")
        ? completed({
            job: { status: "failed", lastErrorCode: NEGATIVE_CONTROL_CAUSE },
            counts: { chunkCount: 0, vectorCount: 0, documentCount: 1 },
            notRunning: true,
            escaped: null,
            documents: {},
            afterJobErrors: [],
          })
        : indexedSingle(fixture.entries)(spec);
    const run = await runStubbed(fixture, cancelResumeStub({ settled: 1 }), damaged);
    const [first] = run.negativeControl.entries;
    expect(first.observed).toMatchObject({ outcome: "failed", cause: NEGATIVE_CONTROL_CAUSE });
    expect(first.problems).toContain("failure-not-named-for-document");
    expect(first.red).toBe(false);
    expect(run.negativeControl.ok).toBe(false);
  });

  it("keeps the rows gathered before a lab failure in the failed result", async () => {
    const fixture = twoEntryCache("partial");
    const failure = await runStubbed(fixture, cancelResumeStub(sameState(fixture))).catch(
      (error) => error,
    );
    expect(failure).toBeInstanceOf(BenchFailure);
    const result = failedResult({
      corpus: { digest: "x" },
      setup: { summary: "s" },
      runId: "r",
      reason: failure.reason,
      partial: failure.partial,
    });
    expect(result.exitCode).toBe(2);
    expect(result.partialDocuments.map((row) => row.id)).toEqual(["pdf-a", "doc-a"]);
    expect(result.partialAllDocuments).toMatchObject({ problems: [] });
    expect(toMarkdown(result)).toContain("All documents in one job (not counted)");
    expect(toMarkdown(result)).toContain(
      "Cancelled in the middle and resumed (not counted): not-judged; problems: none; cancelled at 2 of 2 documents",
    );
    expect(result.partialCancelResume.cancelledAt).toMatchObject({ settled: 2, corpus: 2 });
    const withCancel = failedResult({
      setup: {},
      reason: "r",
      partial: { ...failure.partial, cancelResume: { status: "succeeded", problems: ["p"] } },
    });
    expect(toMarkdown(withCancel)).toContain(
      "Cancelled in the middle and resumed (not counted): succeeded; problems: p",
    );
    // A cancel job that left no result: the failed result says where it stopped is unknown.
    const crashedCancel = failedResult({
      setup: {},
      reason: "r",
      partial: { ...failure.partial, cancelResume: { status: "crash", problems: ["crash"] } },
    });
    expect(toMarkdown(crashedCancel)).toContain(
      "(not counted): crash; problems: crash; cancelled at unknown, the job left no result",
    );
    expect(toMarkdown(result)).toContain("observed before the failure");
    // Header and rows of the document table stay in step.
    expect(documentTableCells(toMarkdown(result))).toHaveLength(1);
    expect(toMarkdown(failedResult({ setup: {}, reason: "r" }))).not.toContain("observed before");
  });

  it("shows a property declared uncovered in the property table with its reason", () => {
    const markdown = toMarkdown({
      corpusDigest: "d",
      corpusEntries: 0,
      setup: { summary: "s" },
      uncoveredProperties: [{ property: "identity-h-without-tounicode", reason: "no clear terms" }],
      documents: [],
      allDocuments: { status: "succeeded" },
      cancelResume: { status: "succeeded" },
      negativeControl: { entries: [] },
      summary: { "as-expected": 0, finding: 0, undecided: 0 },
      batchFindings: [],
      exitCode: 0,
    });
    expect(markdown).toContain(
      "| identity-h-without-tounicode | 0, not covered: no clear terms | - | - | - |",
    );
    expect(markdown).toContain(
      "Required properties not covered by any document: identity-h-without-tounicode.",
    );
  });
});

describe("document corpus lab: the job's own end is judged", () => {
  const expected = (outcome, cause) => ({ expected: cause ? { outcome, cause } : { outcome } });

  it("derives the status a job must end with from the fixed expectations", () => {
    const indexed = expected("indexed");
    const parser = expected("failed", "DISCOVERY_FAILED:PARSER_FAILED");
    const embed = expected("failed", "EMBEDDING_ADAPTER_FAILED");
    const open = expected("undecided");
    expect(expectedJobStatus([indexed])).toBe("succeeded");
    expect(expectedJobStatus([expected("skipped-unsupported")])).toBe("succeeded");
    expect(expectedJobStatus([parser])).toBe("failed");
    expect(expectedJobStatus([open])).toBeUndefined();
    expect(expectedJobStatus([parser, open])).toBeUndefined();
    // Per-document discovery failures count against the majority like any other failure.
    expect(expectedJobStatus([indexed, parser, parser])).toBe("failed");
    expect(expectedJobStatus([indexed, parser])).toBe("succeeded");
    expect(expectedJobStatus([indexed, indexed, parser, parser])).toBe("succeeded");
    expect(expectedJobStatus([indexed, embed, embed])).toBe("failed");
    expect(expectedJobStatus([indexed, embed, open])).toBeUndefined();
    expect(expectedJobStatus([])).toBeUndefined();
    // A cause the discovery walk can also report may be counted apart: the status stays open.
    expect(
      expectedJobStatus([indexed, expected("failed", "DISCOVERY_FAILED:READ_FAILED")]),
    ).toBeUndefined();
  });

  it("flags a failed job behind an indexed document and a badly named job cause", () => {
    const job = (status, lastErrorCode) =>
      completed({
        job: { status, lastErrorCode },
        counts: { chunkCount: 3, vectorCount: 3 },
        notRunning: true,
        escaped: null,
        documents: { "a.pdf": { outcome: "indexed", chunks: 3, vectors: 3 } },
        afterJobErrors: [],
      });
    expect(
      observeSingle(job("failed", "INDEXING_INTERNAL_ERROR"), "a.pdf", "succeeded").problems,
    ).toEqual(["job-status:failed"]);
    expect(
      observeSingle(job("failed", "INDEXING_INTERRUPTED"), "a.pdf", "succeeded").problems,
    ).toEqual(["job-status:failed", "job-interrupted-code-for-in-process-failure"]);
    expect(
      observeSingle(job("succeeded", "SOMETHING_OPEN"), "a.pdf", "succeeded").problems,
    ).toEqual(["job-cause-outside-closed-set"]);
    expect(observeSingle(job("succeeded", null), "a.pdf", "succeeded").problems).toEqual([]);
    expect(jobStatusProblems({ status: "failed", lastErrorCode: null }, undefined)).toEqual([]);
  });

  it("reports a job without an end as a missing outcome, not as an open cause", () => {
    const job = completed({
      job: { status: "no-terminal-event" },
      counts: null,
      notRunning: true,
      escaped: "TypeError",
      documents: {},
      afterJobErrors: [],
    });
    const { observed, problems } = observeSingle(job, "a.pdf", "succeeded");
    expect(observed.outcome).toBe("missing");
    expect(problems).toEqual(["escaped-throw", "job-without-end", "no-document-outcome"]);
  });

  it("flags an outcome no entry can expect and a job cancelled without a cancel, even undecided", () => {
    const result = (status, outcome) =>
      completed({
        job: { status, processedDocuments: 1, failedDocuments: 0, skippedDocuments: 0 },
        settledSeen: 1,
        counts: null,
        notRunning: true,
        escaped: null,
        documents: { "a.pdf": { outcome, chunks: 1, vectors: 0 } },
        afterJobErrors: [],
      });
    expect(observeSingle(result("succeeded", "not-embedded"), "a.pdf", undefined).problems).toEqual(
      ["outcome-no-entry-expects:not-embedded"],
    );
    expect(observeSingle(result("cancelled", "indexed"), "a.pdf", undefined).problems).toEqual([
      "cancelled-without-cancel",
    ]);
    expect(observeSingle(result("succeeded", "indexed"), "a.pdf", undefined).problems).toEqual([]);
  });

  it("flags counters that differ from the documents the lab saw settle", () => {
    const job = completed({
      job: { status: "succeeded", processedDocuments: 2, failedDocuments: 0, skippedDocuments: 0 },
      settledSeen: 1,
      counts: null,
      notRunning: true,
      escaped: null,
      documents: { "a.pdf": { outcome: "indexed", chunks: 1, vectors: 1 } },
      afterJobErrors: [],
    });
    expect(observeSingle(job, "a.pdf", "succeeded").problems).toEqual([
      "job-counters-inconsistent",
    ]);
  });

  it("flags a job without an end even where an undecided entry leaves the status open", () => {
    const job = completed({
      job: { status: "no-terminal-event" },
      counts: null,
      notRunning: true,
      escaped: null,
      documents: { "a.pdf": { outcome: "indexed", chunks: 1, vectors: 1 } },
      afterJobErrors: [],
    });
    expect(observeSingle(job, "a.pdf", undefined).problems).toEqual(["job-without-end"]);
  });

  it("names a refused download's reason in the run instead of not-available", async () => {
    const cacheDir = freshDir("refused");
    const gone = cacheEntry(cacheDir, "gone", "pdf", Buffer.from("x"), { outcome: "indexed" });
    rmSync(join(cacheDir, gone.sha256));
    const { unavailable } = await checkAvailability(
      { documents: [gone] },
      cacheDir,
      new Map([["gone", "checksum-mismatch"]]),
    );
    expect(unavailable.map((item) => item.outcome)).toEqual(["checksum-mismatch"]);
  });
});

describe("document corpus lab: the job's own setup", () => {
  it("opens the job store encrypted like the server's, so another key cannot read it", () => {
    const dbPath = join(freshDir("sealed"), "knowledge.sqlite");
    const store = lk.openKnowledgeStore(labStoreOptions(dbPath));
    store.close();
    const otherKey = {
      dbPath,
      protection: {
        mode: "encrypted-key-provider",
        keyProvider: { providerId: "other", resolveKey: () => new Uint8Array(32).fill(7) },
      },
    };
    expect(() => lk.openKnowledgeStore(otherKey).close()).toThrow();
    lk.openKnowledgeStore(labStoreOptions(dbPath)).close();
  });

  it("embeds through an array batch port that gives the same vectors as single requests", async () => {
    const adapter = labEmbeddingAdapter(testing);
    expect(typeof adapter.requestBatch).toBe("function");
    const batch = await adapter.requestBatch({ inputs: ["alpha", "beta"] });
    const single = await adapter.request({ input: "beta" });
    expect(batch.ok).toBe(true);
    expect(batch.value).toHaveLength(2);
    expect([...batch.value[1].vector]).toEqual([...single.value.vector]);
    const refusing = labEmbeddingAdapter({
      scriptedAdapter: () => ({
        request: async (request) =>
          request.input === "bad" ? { ok: false, kind: "transport" } : { ok: true, value: {} },
      }),
    });
    expect(await refusing.requestBatch({ inputs: ["good", "bad"] })).toEqual({
      ok: false,
      kind: "transport",
    });
  });

  it("ends with the lab I/O code when it cannot read its spec, which the parent calls a lab failure", () => {
    const child = fileURLToPath(
      new URL("../testing/document-corpus-lab/job-child.mjs", import.meta.url),
    );
    const missing = join(freshDir("io"), "absent-spec.json");
    const run = spawnSync(process.execPath, [child, missing], { windowsHide: true });
    expect(run.status).toBe(LAB_IO_EXIT);
    const exit = { hung: false, peakRssBytes: 1, memoryMarker: false, memoryLimitBytes: 10 };
    expect(classifyExit({ ...exit, code: LAB_IO_EXIT, result: undefined, labIo: true })).toBe(
      "bench-error",
    );
    expect(classifyExit({ ...exit, code: LAB_IO_EXIT, result: undefined })).toBe("crash");
  });
});

describe("document corpus lab: who a throw belongs to", () => {
  // A product whose job yields the given events, then throws or ends.
  function fakeProduct(events, failure) {
    return {
      lk: {
        nullOcrAdapter: { ocrPage: () => undefined },
        createDefaultParserRegistry: () => ({}),
        createProgressivePdfExtractor: () => ({}),
        findResumableJob: () => undefined,
        async *runIndexingJob() {
          yield* events;
          if (failure !== undefined) throw failure;
        },
      },
      testing: { scriptedAdapter: () => ({ request: async () => ({ ok: true, value: {} }) }) },
      largeDocument: { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY: {} },
      workspace: { nodeWorkspaceFs: {} },
    };
  }
  const options = {
    heartbeat: () => undefined,
    extractionCapabilities: { ocr: "unavailable" },
    errors: [],
  };

  it("records a throw from the product's iterator as the job's escaped finding", async () => {
    const run = await runOnce(fakeProduct([], new RangeError("x")), {}, options);
    expect(run.escaped).toBe("RangeError");
    expect(run.job.status).toBe("no-terminal-event");
  });

  it("composes the server's large-document policy and refuses a product without a composed export", async () => {
    const product = await loadProduct();
    const { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } =
      await import("@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document");
    expect(DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.largeFileThresholdBytes).toBe(64 * 1024 * 1024);
    const composed = indexingOptions(
      product,
      {},
      {
        signal: new globalThis.AbortController().signal,
        onActivity: () => undefined,
        onEmbeddingRequest: () => undefined,
        resume: false,
        extractionCapabilities: { ocr: "unavailable" },
      },
    );
    expect(composed.largeDocumentPolicy).toBe(DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY);
    expect(missingExports(product)).toEqual([]);
    // A value read from an entry that exports it as a type only is missing, and named.
    const contractsRoot = await import("@oscharko-dev/keiko-contracts");
    expect(missingExports({ ...product, largeDocument: contractsRoot })).toEqual([
      "largeDocument.DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY",
    ]);
    expect(missingExports({})).toHaveLength(Object.values(COMPOSED_EXPORTS).flat().length);
    // Loading refuses such a product before any job, as the lab's failure, naming what is missing.
    expect(checkedProduct(product)).toBe(product);
    expect(() => checkedProduct({ ...product, largeDocument: contractsRoot })).toThrow(
      "product exports missing: largeDocument.DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY",
    );
  });

  it("names a thrown value the lab cannot inspect unreadable, as the job's finding", async () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const badName = new Error("x");
    Object.defineProperty(badName, "name", {
      get() {
        throw new TypeError("product");
      },
    });
    for (const thrown of [proxy, badName]) {
      const run = await runOnce(fakeProduct([], thrown), {}, options);
      expect(run.escaped).toBe("unreadable-error");
    }
    // A start that throws at once is the job's escaped finding too.
    const product = fakeProduct([]);
    product.lk.runIndexingJob = () => {
      throw new RangeError("start");
    };
    const started = await runOnce(product, {}, options);
    expect(started.escaped).toBe("RangeError");
    expect(started.job.status).toBe("no-terminal-event");
    // An after-job step that throws such a value is named the same way.
    const errors = [];
    expect(
      afterJob(errors, "pod-summary", () => {
        throw proxy;
      }),
    ).toBeNull();
    expect(errors).toEqual(["pod-summary:unreadable-error"]);
  });

  it("checks every field the lab reads against its closed values", async () => {
    const holder = Object.create(null);
    const result = (status) => ({
      status,
      totalDocuments: 1,
      processedDocuments: 1,
      failedDocuments: 0,
      skippedDocuments: 0,
    });
    const run = await runOnce(
      fakeProduct([
        { kind: "document-embedded", documentId: holder, vectorCount: 1 },
        { kind: "document-failed", relativePath: holder, error: { code: "PARSER_FAILED" } },
        { kind: "document-skipped", documentId: "d", reason: "bored" },
        { kind: "job-completed", result: result("cancelled") },
        { kind: "job-completed", result: result("succeeded") },
        { kind: "document-discovered", relativePath: "late.pdf" },
      ]),
      {},
      options,
    );
    expect(run.malformedEvents).toEqual([
      "malformed-event:after-end",
      "malformed-event:document-embedded",
      "malformed-event:document-failed",
      "malformed-event:document-skipped",
      "malformed-event:job-completed",
    ]);
    expect(run.job.status).toBe("succeeded");
  });

  it("records events the lab cannot read as the job's finding", async () => {
    const run = await runOnce(
      fakeProduct([
        null,
        { kind: "document-failed", relativePath: "x.pdf" },
        { kind: "document-embedded", documentId: "d", vectorCount: "many" },
        // A field the union does not declare for a kind is still checked where the lab reads it.
        { kind: "document-chunked", documentId: "d", chunkCount: 1, relativePath: { a: 1 } },
        { kind: "document-skipped", documentId: "d", reason: "unchanged", relativePath: 5 },
        { kind: "document-failed", documentId: { a: 1 }, error: { code: "PARSER_FAILED" } },
        { kind: "job-progress", result: { status: "weird" } },
        { kind: "job-completed", result: null },
      ]),
      {},
      options,
    );
    expect(run.malformedEvents).toEqual([
      "malformed-event:document-chunked",
      "malformed-event:document-embedded",
      "malformed-event:document-failed",
      "malformed-event:document-skipped",
      "malformed-event:job-completed",
      "malformed-event:no-kind",
      "malformed-event:unknown-kind",
    ]);
    expect(run.documents).toEqual({});
    // Neither an unknown kind nor an unreadable end is taken as the job's end.
    expect(run.job.status).toBe("no-terminal-event");
  });

  it("records a product event that throws or is no plain data as unreadable, never a lab fault", async () => {
    const throwing = {
      get kind() {
        throw new TypeError("product");
      },
    };
    const { proxy, revoke } = Proxy.revocable({ kind: "document-discovered" }, {});
    revoke();
    let beats = 0;
    const run = await runOnce(
      fakeProduct([
        throwing,
        { kind: "document-discovered", relativePath: "a.pdf", extra: () => undefined },
        {
          kind: "job-completed",
          result: {
            status: "succeeded",
            totalDocuments: 0,
            processedDocuments: 0,
            failedDocuments: 0,
            skippedDocuments: 0,
          },
        },
      ]),
      {},
      { ...options, heartbeat: () => (beats += 1) },
    );
    expect(run.malformedEvents).toEqual(["malformed-event:unreadable"]);
    // Every event before the end is progress, the unreadable ones included.
    expect(beats).toBe(3);
    // A readable event after them is still followed.
    expect(run.job.status).toBe("succeeded");
    // A step whose own fields throw is unreadable too; a plain step is copied, not shared.
    const step = {
      get done() {
        throw new TypeError("product");
      },
    };
    expect(readStep(step)).toEqual({ done: false });
    expect(readStep({ done: true })).toEqual({ done: true });
    // A revoked proxy cannot even pass an async generator's yield; read directly it is unreadable.
    expect(readStep({ done: false, value: proxy })).toEqual({ done: false });
    const value = { kind: "job-started" };
    const read = readStep({ done: false, value });
    expect(read.event).toEqual(value);
    expect(read.event).not.toBe(value);
  });

  it("waits until the indexing message is sent before any product code of the job runs", async () => {
    const order = [];
    let deliver;
    const product = fakeProduct([]);
    const runIndexingJob = product.lk.runIndexingJob;
    product.lk.runIndexingJob = (jobOptions) => {
      order.push("product");
      return runIndexingJob(jobOptions);
    };
    const pending = runOnce(
      product,
      {},
      {
        ...options,
        onIndexing: () =>
          new Promise((resolve) => {
            deliver = () => {
              order.push("delivered");
              resolve();
            };
          }),
      },
    );
    await Promise.resolve();
    expect(order).toEqual([]);
    deliver();
    await pending;
    expect(order).toEqual(["delivered", "product"]);
  });

  it("takes no event after the job's end as progress", async () => {
    let beats = 0;
    const result = {
      status: "succeeded",
      totalDocuments: 0,
      processedDocuments: 0,
      failedDocuments: 0,
      skippedDocuments: 0,
    };
    const run = await runOnce(
      fakeProduct([
        { kind: "job-completed", result },
        { kind: "document-discovered", relativePath: "late.pdf" },
        { kind: "document-discovered", relativePath: "later.pdf" },
      ]),
      {},
      { ...options, heartbeat: () => (beats += 1) },
    );
    expect(run.malformedEvents).toEqual(["malformed-event:after-end"]);
    expect(beats).toBe(1);
  });

  it("lets a fault in the lab's own tracking end the child instead of blaming the product", async () => {
    const failingHeartbeat = () => {
      throw new TypeError("lab");
    };
    const event = { kind: "document-extracted", documentId: "d", relativePath: "a.pdf" };
    await expect(
      runOnce(fakeProduct([event]), {}, { ...options, heartbeat: failingHeartbeat }),
    ).rejects.toThrow(TypeError);
  });

  it("names pod counts that are not whole numbers as the summary step's finding", () => {
    const product = (counts) => ({
      lk: { getCapsule: () => ({}), buildKnowledgePodSummary: () => ({ counts }) },
    });
    const good = { documentCount: 2, chunkCount: 3, vectorCount: 3 };
    expect(podCounts(product(good), {})).toEqual(good);
    const errors = [];
    expect(
      afterJob(errors, "pod-summary", () => podCounts(product({ ...good, chunkCount: 1.5 }), {})),
    ).toBeNull();
    expect(errors).toEqual(["pod-summary:MalformedCounts"]);
  });

  it("keeps the product's own text out of a job's cause and a thrown error's name", async () => {
    const leaky = "C:/Users/someone/private/a.pdf | quoted page text";
    const product = fakeProduct([]);
    const result = {
      status: "failed",
      totalDocuments: 0,
      processedDocuments: 0,
      failedDocuments: 0,
      skippedDocuments: 0,
      lastError: { code: leaky },
    };
    product.lk.runIndexingJob = async function* () {
      yield { kind: "job-failed", error: { code: "INDEXING_INTERNAL_ERROR" }, result };
      const error = new Error("x");
      error.name = leaky;
      throw error;
    };
    const run = await runOnce(product, {}, options);
    expect(run.job.lastErrorCode).toMatch(/^open:[0-9a-f]{16}$/u);
    expect(run.escaped).toMatch(/^unnamed-error:[0-9a-f]{16}$/u);
    expect(JSON.stringify(run)).not.toContain("someone");
  });

  it("keeps an event for a file the lab never placed apart, without its name", async () => {
    const product = fakeProduct([]);
    product.lk.runIndexingJob = async function* () {
      yield { kind: "document-extracted", documentId: "a", relativePath: "doc-1.pdf" };
      yield { kind: "document-embedded", documentId: "a", vectorCount: 1 };
      yield {
        kind: "document-failed",
        relativePath: "C:/x/Quarterly list of someone.pdf",
        error: { code: "DISCOVERY_FAILED:PARSER_FAILED" },
      };
    };
    const run = await runOnce(product, {}, { ...options, placed: new Set(["doc-1.pdf"]) });
    expect(Object.keys(run.documents)).toEqual(["(unattributed)", "doc-1.pdf"]);
    expect(JSON.stringify(run)).not.toContain("someone");
    const job = completed({ ...run, counts: null, afterJobErrors: [] });
    expect(observeSingle(job, "doc-1.pdf", undefined).problems).toContain("unattributed-event");
  });

  it("counts the embedding requests a job makes after the cancel", async () => {
    const product = fakeProduct([]);
    product.lk.runIndexingJob = async function* (jobOptions) {
      yield { kind: "document-extracted", documentId: "a", relativePath: "a.pdf" };
      yield { kind: "document-embedded", documentId: "a", vectorCount: 1 };
      await jobOptions.embeddingAdapter.requestBatch({ inputs: ["late"] });
      await jobOptions.embeddingAdapter.request({ input: "late" });
    };
    const run = await runOnce(product, {}, { ...options, cancelAfter: 1 });
    expect(run.abortSent).toBe(true);
    expect(run.embeddingAfterAbort).toBe(2);
  });

  it("counts a document first discovered after the cancel as work started late", async () => {
    const product = fakeProduct([]);
    product.lk.runIndexingJob = async function* () {
      yield { kind: "document-extracted", documentId: "a", relativePath: "a.pdf" };
      yield { kind: "document-embedded", documentId: "a", vectorCount: 1 };
      yield { kind: "document-discovered", relativePath: "b.pdf" };
    };
    const placed = new Set(["a.pdf", "b.pdf"]);
    const run = await runOnce(product, {}, { ...options, cancelAfter: 1, placed });
    expect(run.startedAfterAbort).toBe(1);
  });

  it("counts the documents a job first reports after the cancel", async () => {
    const events = ["a", "b", "c"].flatMap((id) => [
      { kind: "document-extracted", documentId: id, relativePath: `${id}.pdf` },
      { kind: "document-embedded", documentId: id, vectorCount: 1 },
    ]);
    const run = await runOnce(fakeProduct(events), {}, { ...options, cancelAfter: 1 });
    expect(run.abortSent).toBe(true);
    expect(run.startedAfterAbort).toBe(2);
  });
});

describe("document corpus lab: a difference is measured, not assumed", () => {
  it("names the document whose outcome differs inside the all-documents job", async () => {
    const fixture = twoEntryCache("all-differs");
    const single = indexedSingle(fixture.entries);
    const all = indexedSingle(fixture.entries, {
      documents: {
        ...indexedDocuments(fixture.entries),
        [fileNameFor(fixture.docx)]: { outcome: "empty", chunks: 0 },
      },
    });
    const run = await runCorpus(
      { documents: fixture.entries },
      {
        cacheDir: fixture.cacheDir,
        runDir: join(fixture.cacheDir, "run"),
        log: () => undefined,
        spawn: stubSpawn({ single, all, "cancel-resume": cancelResumeStub({ settled: 1 }) }),
      },
    );
    expect(run.allDocuments.differsFromSingle).toEqual([fixture.docx.id]);
  });

  it("reports a resumed state with other counts, another status or a document left out", async () => {
    const fixture = twoEntryCache("resume-differs");
    const documents = indexedDocuments(fixture.entries);
    const resume = async (extra) =>
      (await runStubbed(fixture, cancelResumeStub({ settled: 1, documents, ...extra })))
        .cancelResume;
    expect(await resume({})).toMatchObject({
      midway: true,
      statusEqual: true,
      countsEqual: true,
      differsFromUninterrupted: [],
      problems: [],
    });
    for (const key of ["documentCount", "chunkCount", "vectorCount"]) {
      expect(await resume({ resumedCounts: { [key]: 2 } }), key).toMatchObject({
        statusEqual: true,
        countsEqual: false,
      });
    }
    expect(await resume({ resumedStatus: "failed" })).toMatchObject({
      statusEqual: false,
      countsEqual: true,
    });
    // A document the resumed run never reported keeps the cancelled run's outcome in the merge, so
    // only its silence shows that it was passed over.
    const silent = await resume({ resumeUnreported: [fileNameFor(fixture.pdf)] });
    expect(silent.differsFromUninterrupted).toEqual([]);
    expect(silent.problems).toEqual(["resume-document-not-reported:1"]);
  });

  it("keeps each job's documents and store only when asked", async () => {
    const fixture = twoEntryCache("keep-stores");
    const run = async (name, keepStores) => {
      const runDir = join(fixture.cacheDir, name);
      const single = indexedSingle(fixture.entries);
      await runCorpus(
        { documents: fixture.entries },
        {
          cacheDir: fixture.cacheDir,
          runDir,
          keepStores,
          log: () => undefined,
          spawn: stubSpawn({
            single,
            all: single,
            "cancel-resume": cancelResumeStub({ settled: 1 }),
          }),
        },
      );
      return existsSync(join(runDir, "jobs", `single-${fixture.pdf.id}`, "docs"));
    };
    expect(await run("kept", true)).toBe(true);
    expect(await run("removed", false)).toBe(false);
  });
});

describe("document corpus lab: the real job process", () => {
  const dir = freshDir("real-child");
  const jobChild = new URL("../testing/document-corpus-lab/job-child.mjs", import.meta.url).href;

  // The real entry of a job over a small product whose `runIndexingJob` is the given source.
  function realChild(name, runIndexingJob) {
    return childScript(
      dir,
      name,
      `import { runJobProcess } from ${JSON.stringify(jobChild)};
const store = { close: () => undefined };
const nothing = () => undefined;
const lk = {
  nullOcrAdapter: { ocrPage: nothing },
  discoverExtractionCapabilities: async () => ({ ocr: "unavailable" }),
  openKnowledgeStore: () => store,
  createCapsule: nothing,
  addSourceToCapsule: nothing,
  createDefaultParserRegistry: nothing,
  createProgressivePdfExtractor: nothing,
  findResumableJob: nothing,
  getCapsule: nothing,
  buildKnowledgePodSummary: () => ({ counts: { documentCount: 1, chunkCount: 1, vectorCount: 1 } }),
  runIndexingJob: ${runIndexingJob},
};
await runJobProcess(process.argv[2], async () => ({
  lk,
  testing: { scriptedAdapter: () => ({ request: nothing }) },
  largeDocument: {},
  policy: { standardPodModelUsePolicy: nothing },
  workspace: {},
}));
`,
    );
  }

  function jobSpec(name) {
    const docsDir = join(dir, name, "docs");
    mkdirSync(docsDir, { recursive: true });
    return { mode: "single", docsDir, storeDir: join(dir, name, "store") };
  }

  it("has the network shut before any product code runs", async () => {
    // A data address needs no network, so an open fetch would answer it.
    const childPath = realChild(
      "fetching",
      'async function* () { await fetch("data:text/plain,open"); yield { kind: "job-started" }; }',
    );
    const job = await spawnJob(jobSpec("fetching"), { jobDir: join(dir, "j-fetching"), childPath });
    expect(job.status).toBe("completed");
    expect(job.result.escaped).toBe("Error");
    expect(job.result.malformedEvents).toEqual([]);
  }, 120_000);

  it("ends a product that waits forever as a hang, not as Node's own exit", async () => {
    const childPath = realChild(
      "waiting",
      "() => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => undefined) }) })",
    );
    // The first wait covers the start of the process; once it said it calls the product, a job that
    // is kept alive falls silent, while one that is not has already ended by itself.
    let waits = 0;
    const timers = {
      clearTimeout: globalThis.clearTimeout,
      setTimeout: (expire) => {
        waits += 1;
        return globalThis.setTimeout(expire, waits === 1 ? 100_000 : 2000);
      },
    };
    const job = await spawnJob(jobSpec("waiting"), {
      jobDir: join(dir, "j-waiting"),
      childPath,
      timers,
    });
    expect(job.status).toBe("hang");
  }, 120_000);

  it("starts a job with the allowlisted environment only", async () => {
    const seen = [];
    vi.stubEnv("KEIKO_LOCAL_KNOWLEDGE_TOKENIZER", "leaks");
    try {
      const forkImpl = (_path, _args, options) => {
        seen.push(options);
        const child = new EventEmitter();
        child.kill = () => undefined;
        globalThis.queueMicrotask(() => child.emit("error", new Error("not started")));
        return child;
      };
      const jobDir = join(dir, "j-environment");
      const job = await spawnJob(jobSpec("environment"), { jobDir, forkImpl });
      expect(job.status).toBe("bench-error");
      expect(seen).toHaveLength(1);
      expect(seen[0].windowsHide).toBe(true);
      expect(seen[0].env).toEqual(
        childEnvironment(join(jobDir, "peak-rss.txt"), 2 * 1024 * 1024 * 1024),
      );
      expect(seen[0].env).not.toHaveProperty("KEIKO_LOCAL_KNOWLEDGE_TOKENIZER");
      expect(seen[0].env.KEIKO_OS_KEYCHAIN).toBe("off");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
