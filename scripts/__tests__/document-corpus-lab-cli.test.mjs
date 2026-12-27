// Document corpus lab (#4836): the command line, its result files and exit codes, without network.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import {
  commandCompare,
  commandDownload,
  commandRun,
  main,
  parseArgs,
  readDownloadStatus,
  productBuilt,
} from "../testing/document-corpus-lab/cli.mjs";
import {
  fileNameFor,
  MIN_ENTRIES,
  parseCorpus,
  REQUIRED_PROPERTIES,
} from "../testing/document-corpus-lab/corpus.mjs";
import { buildDocx, buildTextPdf } from "../testing/document-corpus-lab/test-documents.mjs";

const roots = [];

function freshDir() {
  const root = mkdtempSync(join(tmpdir(), "document-corpus-lab-cli-"));
  roots.push(root);
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A valid list of generated documents, with their bytes by digest. */
function generatedList(dir) {
  const bytesByDigest = new Map();
  const documents = Array.from({ length: MIN_ENTRIES }, (_value, index) => {
    const isWord = index === 1;
    const bytes = isWord
      ? buildDocx([`word ${String(index)}`])
      : buildTextPdf([`page ${String(index)}`]);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    bytesByDigest.set(sha256, bytes);
    return {
      id: `gen-${String(index).padStart(2, "0")}`,
      url: `https://example.test/gen-${String(index)}.${isWord ? "docx" : "pdf"}`,
      sha256,
      sizeBytes: bytes.length,
      licence: "generated in the test",
      termsUrl: "https://example.test/terms",
      properties: [REQUIRED_PROPERTIES[index % REQUIRED_PROPERTIES.length]],
      expected: { outcome: "indexed" },
      rationale: "generated text document",
      verifiedBy: "built in code",
    };
  });
  const corpusPath = join(dir, "corpus.json");
  writeFileSync(corpusPath, JSON.stringify({ schemaVersion: 1, documents }));
  return { corpusPath, documents, bytesByDigest };
}

function fetchFrom(documents, bytesByDigest, missing = new Set()) {
  return async (url) => {
    const entry = documents.find((item) => item.url === String(url));
    if (entry === undefined || missing.has(entry.id))
      return new globalThis.Response(null, { status: 404 });
    return new globalThis.Response(bytesByDigest.get(entry.sha256), { status: 200 });
  };
}

function okSpawn(documents) {
  const names = Object.fromEntries(
    documents.map((entry) => [fileNameFor(entry), { outcome: "indexed" }]),
  );
  const single = (spec) => {
    const listed = Object.keys(names).filter((name) => existsSync(join(spec.docsDir, name)));
    const damaged = spec.docsDir.includes("negative-control");
    const documentsOut = Object.fromEntries(
      listed.map((name) => [
        name,
        damaged
          ? { outcome: "failed", cause: "DISCOVERY_FAILED:MALFORMED_INPUT", messageSha256: "m" }
          : { outcome: "indexed" },
      ]),
    );
    return {
      status: "completed",
      durationMs: 1,
      peakRssBytes: 1,
      result: {
        job: damaged
          ? { status: "failed", lastErrorCode: "DISCOVERY_FAILED:MALFORMED_INPUT" }
          : { status: "succeeded", lastErrorCode: null },
        counts: { chunkCount: 1, vectorCount: 1, documentCount: listed.length },
        notRunning: true,
        escaped: null,
        documents: documentsOut,
      },
    };
  };
  const cancelResume = () => ({
    status: "completed",
    durationMs: 1,
    peakRssBytes: 1,
    result: {
      cancelled: {
        job: {
          status: "cancelled",
          // The lab cancels once half the documents settled.
          processedDocuments: Math.floor(documents.length / 2),
          failedDocuments: 0,
          skippedDocuments: 0,
        },
        notRunning: true,
        escaped: null,
        abortSent: true,
        startedAfterAbort: 0,
      },
      resumed: { job: { status: "succeeded" }, notRunning: true, escaped: null },
      documents: names,
      counts: { chunkCount: 1, vectorCount: 1, documentCount: documents.length },
    },
  });
  return async (spec) => (spec.mode === "cancel-resume" ? cancelResume() : single(spec));
}

describe("document corpus lab: command line", () => {
  it("parses the three commands and refuses everything else", () => {
    expect(parseArgs(["run", "--keep-stores", "--lab-dir", "x"])).toMatchObject({
      command: "run",
      keepStores: true,
    });
    expect(parseArgs(["compare", "a.json", "b.json"]).files).toEqual(["a.json", "b.json"]);
    expect(parseArgs(["fly"]).error).toContain("command must be");
    expect(parseArgs(["run", "--fast"]).error).toBe("unknown option --fast");
    expect(parseArgs(["run", "--lab-dir"]).error).toBe("--lab-dir needs a folder");
    for (const word of ["--keep-stores", "--other", ""])
      expect(parseArgs(["run", "--lab-dir", word]).error).toBe("--lab-dir needs a folder");
    expect(parseArgs(["compare", "a.json"]).error).toBe("compare needs two result files");
    expect(parseArgs(["download", "extra"]).error).toBe("unexpected argument extra");
  });

  it("downloads a list into the cache and reports a missing address with exit code 1", async () => {
    const dir = freshDir();
    const { corpusPath, documents, bytesByDigest } = generatedList(dir);
    const lines = [];
    const labDir = join(dir, "lab");
    expect(
      await commandDownload({
        labDir,
        corpusPath,
        fetchImpl: fetchFrom(documents, bytesByDigest),
        log: (line) => lines.push(line),
      }),
    ).toBe(0);
    expect(readdirSync(join(labDir, "cache"))).toHaveLength(MIN_ENTRIES);
    expect(lines.at(-1)).toBe(
      `PASS download: ${String(MIN_ENTRIES)} of ${String(MIN_ENTRIES)} documents verified in the cache`,
    );
    const report = JSON.parse(readFileSync(join(labDir, "download-report.json"), "utf8"));
    expect(report.report.every((item) => item.status === "downloaded")).toBe(true);
    rmSync(join(labDir, "cache"), { recursive: true });
    const missing = new Set([documents[0].id]);
    expect(
      await commandDownload({
        labDir,
        corpusPath,
        fetchImpl: fetchFrom(documents, bytesByDigest, missing),
        log: () => undefined,
      }),
    ).toBe(1);
  });

  it("refuses an invalid list with exit code 2 before any download or job", async () => {
    const dir = freshDir();
    const corpusPath = join(dir, "corpus.json");
    writeFileSync(corpusPath, JSON.stringify({ schemaVersion: 1, documents: [] }));
    const lines = [];
    const fetchImpl = async () => {
      throw new Error("must not fetch");
    };
    expect(
      await commandDownload({
        labDir: dir,
        corpusPath,
        fetchImpl,
        log: (line) => lines.push(line),
      }),
    ).toBe(2);
    expect(lines.some((line) => line.startsWith("FAIL corpus:"))).toBe(true);
    expect(await commandRun({ labDir: dir, corpusPath, runId: "bad", log: () => undefined })).toBe(
      2,
    );
    // The refused run still leaves its result, which says why it does not count.
    const refused = JSON.parse(readFileSync(join(dir, "runs", "bad", "result.json"), "utf8"));
    expect(refused).toMatchObject({
      benchFailure: { reason: "the corpus list is invalid" },
      corpusDigest: null,
      exitCode: 2,
    });
    expect(readFileSync(join(dir, "runs", "bad", "result.md"), "utf8")).toContain(
      "Bench failure: the corpus list is invalid",
    );
    // A list that cannot be read at all leaves its result too, named without its message.
    const absent = join(dir, "absent.json");
    expect(
      await commandRun({ labDir: dir, corpusPath: absent, runId: "gone", log: () => undefined }),
    ).toBe(2);
    const unread = JSON.parse(readFileSync(join(dir, "runs", "gone", "result.json"), "utf8"));
    expect(unread.benchFailure.reason).toBe("the corpus list cannot be read: Error");
  });

  it("writes a failed result with exit code 2 when the product is not built or the cache is empty", async () => {
    const dir = freshDir();
    const { corpusPath } = generatedList(dir);
    expect(
      await commandRun({
        labDir: dir,
        corpusPath,
        runId: "unbuilt",
        productBuilt: () => false,
        log: () => undefined,
      }),
    ).toBe(2);
    const unbuilt = JSON.parse(readFileSync(join(dir, "runs", "unbuilt", "result.json"), "utf8"));
    expect(unbuilt.benchFailure.reason).toContain("npm run build:packages");
    expect(readFileSync(join(dir, "runs", "unbuilt", "result.md"), "utf8")).toContain(
      "Bench failure",
    );
    expect(
      await commandRun({
        labDir: dir,
        corpusPath,
        runId: "empty",
        productBuilt: () => true,
        log: () => undefined,
      }),
    ).toBe(2);
    expect(
      JSON.parse(readFileSync(join(dir, "runs", "empty", "result.json"), "utf8")).benchFailure
        .reason,
    ).toContain("run download first");
  });

  it("carries why the download refused a document into the run, for the same list only", async () => {
    const dir = freshDir();
    const { corpusPath, documents, bytesByDigest } = generatedList(dir);
    // The source of the first document now serves other bytes of the pinned size.
    const changed = Buffer.alloc(documents[0].sizeBytes, 120);
    await commandDownload({
      labDir: dir,
      corpusPath,
      fetchImpl: fetchFrom(documents, new Map([...bytesByDigest, [documents[0].sha256, changed]])),
      log: () => undefined,
    });
    const corpus = parseCorpus(readFileSync(corpusPath, "utf8"));
    expect([...readDownloadStatus(dir, corpus)]).toEqual([[documents[0].id, "checksum-mismatch"]]);
    expect(readDownloadStatus(dir, { ...corpus, digest: "other" }).size).toBe(0);
    const available = documents.slice(1);
    expect(
      await commandRun({
        labDir: dir,
        corpusPath,
        runId: "refused",
        productBuilt: () => true,
        runOptions: { spawn: okSpawn(available) },
        log: () => undefined,
      }),
    ).toBe(1);
    const result = JSON.parse(readFileSync(join(dir, "runs", "refused", "result.json"), "utf8"));
    expect(result.documents[0].observed.outcome).toBe("checksum-mismatch");
  }, 120_000);

  // Five runs over 40 generated documents copy and remove many files: slow on a busy Windows disk.
  it("runs a downloaded list into a result and compares two runs", async () => {
    const dir = freshDir();
    const { corpusPath, documents, bytesByDigest } = generatedList(dir);
    await commandDownload({
      labDir: dir,
      corpusPath,
      fetchImpl: fetchFrom(documents, bytesByDigest),
      log: () => undefined,
    });
    const lines = [];
    const options = {
      labDir: dir,
      corpusPath,
      productBuilt: () => true,
      runOptions: { spawn: okSpawn(documents) },
      log: (line) => lines.push(line),
    };
    expect(await commandRun({ ...options, runId: "one" })).toBe(0);
    expect(await commandRun({ ...options, runId: "two" })).toBe(0);
    expect(lines.filter((line) => line.startsWith("PASS run"))).toHaveLength(2);
    expect(lines.some((line) => line.includes("undecided"))).toBe(false);
    // A required property the list declares uncovered is named on the run line itself.
    const list = JSON.parse(readFileSync(corpusPath, "utf8"));
    for (const item of list.documents) {
      if (item.properties.includes("xfa")) item.properties = ["acroform"];
    }
    list.uncoveredProperties = [{ property: "xfa", reason: "no clear terms" }];
    writeFileSync(corpusPath, JSON.stringify(list));
    lines.length = 0;
    expect(await commandRun({ ...options, runId: "uncovered" })).toBe(0);
    expect(lines.at(-1)).toContain("required properties not covered: xfa");
    // A lab folder that is a file, or a list that cannot be read, ends as a lab failure (exit 2).
    const fileAsFolder = join(dir, "lab-file");
    writeFileSync(fileAsFolder, "x");
    const failLines = [];
    expect(
      await commandRun({ ...options, labDir: fileAsFolder, log: (line) => failLines.push(line) }),
    ).toBe(2);
    expect(
      await commandRun({
        ...options,
        corpusPath: dir,
        runId: "unreadable",
        log: (line) => failLines.push(line),
      }),
    ).toBe(2);
    expect(failLines).toHaveLength(2);
    expect(failLines[0]).toMatch(/^FAIL run: lab error /);
    // The list that cannot be read still leaves a failed result, so its line names that result.
    expect(failLines[1]).toMatch(/^FAIL run: exit code 2; result in /);
    const first = join(dir, "runs", "one", "result.json");
    const second = join(dir, "runs", "two", "result.json");
    expect(readFileSync(join(dir, "runs", "one", "result.md"), "utf8")).toContain(
      "## Property by result",
    );
    const compareLines = [];
    expect(commandCompare({ files: [first, second], log: (line) => compareLines.push(line) })).toBe(
      0,
    );
    expect(compareLines).toEqual(["PASS compare: both runs gave the same result"]);
    const changed = JSON.parse(readFileSync(second, "utf8"));
    changed.documents[0].observed.outcome = "hang";
    writeFileSync(second, JSON.stringify(changed));
    expect(commandCompare({ files: [first, second], log: () => undefined })).toBe(1);
    expect(commandCompare({ files: [first, join(dir, "absent.json")], log: () => undefined })).toBe(
      2,
    );
    const failedPath = join(dir, "failed.json");
    writeFileSync(failedPath, JSON.stringify({ benchFailure: { reason: "x" } }));
    const refusal = [];
    expect(commandCompare({ files: [failedPath, failedPath], log: (l) => refusal.push(l) })).toBe(
      2,
    );
    expect(refusal).toEqual([
      "FAIL compare: a run whose result does not count cannot confirm another",
    ]);
    // One side that does not count is enough, on either side.
    for (const files of [
      [first, failedPath],
      [failedPath, first],
    ]) {
      expect(commandCompare({ files, log: () => undefined })).toBe(2);
    }
    const crashing = {
      ...options,
      runOptions: { spawn: () => Promise.reject(new RangeError("disk")) },
    };
    expect(await commandRun({ ...crashing, runId: "three" })).toBe(2);
    const three = JSON.parse(readFileSync(join(dir, "runs", "three", "result.json"), "utf8"));
    expect(three.benchFailure.reason).toBe("lab error RangeError");
    // A lab folder that is a file makes the download itself fail: a lab error, exit code 2.
    const notAFolder = join(dir, "not-a-folder");
    writeFileSync(notAFolder, "x");
    const downloadLines = [];
    expect(
      await commandDownload({
        labDir: notAFolder,
        corpusPath,
        fetchImpl: fetchFrom(documents, bytesByDigest),
        log: (line) => downloadLines.push(line),
      }),
    ).toBe(2);
    expect(downloadLines.at(-1)).toMatch(/^FAIL download: lab error /);
  }, 240_000);

  it("finds the built product and reports a missing one", () => {
    expect(productBuilt()).toBe(true);
    expect(
      productBuilt(
        () => pathToFileURL(join(tmpdir(), "absent-document-corpus-lab", "index.js")).href,
      ),
    ).toBe(false);
    expect(
      productBuilt(() => {
        throw new Error("not resolvable");
      }),
    ).toBe(false);
    // Every entry the lab or its jobs import counts, not only the indexing package.
    expect(
      productBuilt((name) =>
        name === "@oscharko-dev/keiko-workspace"
          ? pathToFileURL(join(tmpdir(), "absent-document-corpus-lab", "index.js")).href
          : import.meta.resolve(name),
      ),
    ).toBe(false);
  });

  it("loads no product package at import time, so a missing build is the lab's own failure", () => {
    // The parent's modules import the built packages only where a job needs them: a static import
    // would fail before any lab code runs, as a crash read as exit code 1, and write no result.
    const dir = join(import.meta.dirname, "..", "testing", "document-corpus-lab");
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".mjs"))) {
      const source = readFileSync(join(dir, file), "utf8");
      expect(source, file).not.toMatch(/^import[^;]*from "@oscharko-dev\//m);
    }
  });

  it("answers a bad command line with exit code 2", async () => {
    const lines = [];
    expect(await main(["nope"], (line) => lines.push(line))).toBe(2);
    expect(lines[0]).toMatch(/^FAIL command must be/);
    expect(
      await main(
        ["compare", join(tmpdir(), "a-absent.json"), join(tmpdir(), "b-absent.json")],
        () => undefined,
      ),
    ).toBe(2);
  });
});
