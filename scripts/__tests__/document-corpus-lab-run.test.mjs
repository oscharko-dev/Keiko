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
import {
  childEnvironment,
  classifyExit,
  spawnJob,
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

describe("document corpus lab: progress, exits and environment", () => {
  const dir = freshDir("progress");

  it("keeps a job that reports progress alive past the no-progress limit", async () => {
    const steady = childScript(
      dir,
      "steady",
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));',
        'process.send({ type: "progress" });',
        'const beat = setInterval(() => process.send({ type: "progress" }), 100);',
        "setTimeout(() => {",
        "  clearInterval(beat);",
        '  writeFileSync(spec.resultPath, JSON.stringify({ mode: "single" }));',
        "  process.exit(0);",
        "}, 4500);",
        "",
      ].join("\n"),
    );
    const spec = { mode: "single", docsDir: dir, storeDir: dir };
    const job = await spawnJob(spec, {
      jobDir: join(dir, "j-steady"),
      childPath: steady,
      noProgressMs: 3000,
    });
    expect(job.status).toBe("completed");
    expect(job.durationMs).toBeGreaterThan(3000);
  }, 60_000);

  it("calls exit code 3 a crash unless the child wrote its own setup record", async () => {
    const abort = childScript(dir, "abort", "process.exit(3);\n");
    const spec = { mode: "single", docsDir: dir, storeDir: dir };
    const job = await spawnJob(spec, { jobDir: join(dir, "j-abort"), childPath: abort });
    expect(job).toMatchObject({ status: "crash", exitCode: 3 });
  }, 60_000);

  it("passes only the allowlisted variables to a job", () => {
    const env = childEnvironment("peak.txt", 5, {
      PATH: "p",
      SECRET_TOKEN: "s",
      KEIKO_QWEN3_TOKENIZER_ENABLED: "1",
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

function indexedSingle(entries, extra = {}) {
  return () =>
    completed({
      job: { status: "succeeded", lastErrorCode: null },
      counts: { chunkCount: 1, vectorCount: 1, documentCount: 1 },
      notRunning: true,
      escaped: null,
      documents: Object.fromEntries(
        entries.map((entry) => [fileNameFor(entry), { outcome: "indexed" }]),
      ),
      afterJobErrors: [],
      ...extra,
    });
}

function cancelResumeStub({ settled, status = "cancelled", resumed, escaped = null, errors = [] }) {
  return () =>
    completed({
      cancelled: {
        job:
          status === "no-terminal-event"
            ? { status }
            : { status, processedDocuments: settled, failedDocuments: 0, skippedDocuments: 0 },
        notRunning: true,
        escaped,
      },
      resumed:
        resumed === null ? null : { job: { status: "succeeded" }, notRunning: true, escaped: null },
      documents: {},
      counts: resumed === null ? null : { chunkCount: 1, vectorCount: 1, documentCount: 2 },
      afterJobErrors: errors,
    });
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
  it("refuses a cancel that settled no document or every document", async () => {
    const fixture = twoEntryCache("midway");
    await expect(runStubbed(fixture, cancelResumeStub({ settled: 0 }))).rejects.toThrow(
      /did not stop in the middle/,
    );
    await expect(runStubbed(fixture, cancelResumeStub({ settled: 2 }))).rejects.toThrow(
      /did not stop in the middle/,
    );
  });

  it("records a cancelled run without an end and a failed reopen as findings, not lab failures", async () => {
    const fixture = twoEntryCache("no-end");
    const noEnd = await runStubbed(
      fixture,
      cancelResumeStub({ settled: 1, status: "no-terminal-event", escaped: "TypeError" }),
    );
    expect(noEnd.cancelResume).toMatchObject({
      status: "not-judged",
      problems: ["escaped-throw", "cancelled-run-without-end"],
    });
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
    const failure = await runStubbed(fixture, cancelResumeStub({ settled: 2 })).catch(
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
    expect(toMarkdown(result)).toContain("observed before the failure");
    expect(toMarkdown(failedResult({ setup: {}, reason: "r" }))).not.toContain("observed before");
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
    expect(expectedJobStatus([indexed, parser, parser, parser])).toBe("succeeded");
    expect(expectedJobStatus([indexed, embed, embed])).toBe("failed");
    expect(expectedJobStatus([indexed, embed, open])).toBeUndefined();
    expect(expectedJobStatus([])).toBeUndefined();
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
    expect(problems).toEqual([
      "escaped-throw",
      "job-status:no-terminal-event",
      "no-document-outcome",
    ]);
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
