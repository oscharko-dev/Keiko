// Document corpus lab (#4836): the run, on documents generated inside the test. Real measured child
// processes index them through the product; small child scripts written here stand for a crash, a
// hang, a runaway and a job that cannot set itself up. Needs `npm run build:packages`.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { fileNameFor } from "../testing/document-corpus-lab/corpus.mjs";
import {
  NETWORK_REFUSED_MESSAGE,
  refuseNetwork,
  throttledHeartbeat,
} from "../testing/document-corpus-lab/job-child.mjs";
import { classifyExit, spawnJob } from "../testing/document-corpus-lab/job-runner.mjs";
import {
  NEGATIVE_CONTROL_CAUSE,
  truncatePdf,
} from "../testing/document-corpus-lab/negative-control.mjs";
import { buildResult, EXIT_FINDINGS } from "../testing/document-corpus-lab/result.mjs";
import {
  BenchFailure,
  checkAvailability,
  observeSingle,
  runCorpus,
  runJob,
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
    cacheEntry(cacheDir, "word-0", "docx", buildDocx(proseLines("word")), { outcome: "indexed" }),
  );
  documents.push(
    cacheEntry(cacheDir, "word-1", "docx", buildDocx(proseLines("more words")), {
      outcome: "undecided",
    }),
  );
  return { digest: "g".repeat(64), documents };
}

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
    expect(observed["word-0"].outcome).toBe("indexed");
    expect([...run.records.values()].every((rec) => rec.problems.length === 0)).toBe(true);
    expect(run.allDocuments.differsFromSingle).toEqual([]);
    expect(run.cancelResume).toMatchObject({
      midway: true,
      statusEqual: true,
      countsEqual: true,
      differsFromUninterrupted: [],
    });
    expect(run.negativeControl.ok).toBe(true);
    const result = buildResult({ corpus, run, setup: { summary: "test" }, runId: "t" });
    expect(result.summary).toEqual({ "as-expected": 7, finding: 0, undecided: 1 });
    expect(result.exitCode).toBe(0);
    expect(JSON.stringify(result)).not.toContain("ferry leaves");
    expect(existsSync(join(root, "run", "jobs", "single-pdf-0", "store"))).toBe(false);
  }, 600_000);
});

describe("document corpus lab: measured job process", () => {
  const dir = freshDir("children");

  it("classifies a crash, a hang, a runaway and a job that cannot set itself up", async () => {
    const crash = childScript(dir, "crash", "process.exit(7);\n");
    const hang = childScript(dir, "hang", "setInterval(() => undefined, 1000);\n");
    const runaway = childScript(
      dir,
      "runaway",
      "const keep = []; setInterval(() => { keep.push(Buffer.alloc(32 * 1024 * 1024, 1)); }, 20);\n",
    );
    const setup = childScript(
      dir,
      "setup",
      'import { readFileSync, writeFileSync } from "node:fs";\nconst spec = JSON.parse(readFileSync(process.argv[2], "utf8"));\nwriteFileSync(spec.resultPath, JSON.stringify({ benchError: "Error" }));\nprocess.exit(3);\n',
    );
    const spec = { mode: "single", docsDir: dir, storeDir: dir };
    const crashed = await spawnJob(spec, { jobDir: join(dir, "j-crash"), childPath: crash });
    expect(crashed).toMatchObject({ status: "crash", exitCode: 7 });
    const hung = await spawnJob(spec, {
      jobDir: join(dir, "j-hang"),
      childPath: hang,
      noProgressMs: 300,
    });
    expect(hung.status).toBe("hang");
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

  it("never calls a long healthy job a hang because of its total duration", () => {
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
  });
});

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
    await expect(runJob(ctx, "x", [{ entry: pdf }])).rejects.toThrow(/could not set itself up/);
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
    const lateCancel = () =>
      completed({
        cancelled: {
          job: {
            status: "succeeded",
            processedDocuments: 2,
            failedDocuments: 0,
            skippedDocuments: 0,
          },
          notRunning: true,
          escaped: null,
        },
        resumed: { job: { status: "succeeded" }, notRunning: true, escaped: null },
        documents: {},
        counts: { chunkCount: 1, vectorCount: 1, documentCount: 2 },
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
