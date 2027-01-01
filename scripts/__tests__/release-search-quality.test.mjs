import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  checkReleaseSearchQuality,
  readNpmSearchVersions,
  runSearchQualityCommand,
  verifyWaiverApproval,
} from "../check-release-search-quality.mjs";
import { sha256 } from "../lib/digest.mjs";
import {
  evidencePath,
  readSearchQualityEvidence,
  readSearchQualityIdentity,
} from "../lib/search-quality-evidence.mjs";

const name = "@oscharko-dev/keiko";
const approvalReference = "github-issue-comment:oscharko-dev/Keiko#42#54321";
const older = { version: "1.11.0", sha: "8".repeat(40), digest: "8".repeat(64) };
const baseline = { version: "1.12.0", sha: "1".repeat(40), digest: "a".repeat(64) };
const previous = { version: "1.13.0", sha: "2".repeat(40), digest: "b".repeat(64) };
const candidate = { version: "1.14.0", sha: "3".repeat(40), digest: "c".repeat(64) };

const paired = (questions) => ({
  questions,
  meanPairedDifference: -0.003,
  interval95: [-0.01, 0],
});

function tracks() {
  return {
    "identifier-alone": { hitsAt10: paired(40) },
    "identifier-in-question": { hitsAt10: paired(40) },
    "whole-questions": { ndcgAt10: paired(300) },
    "multi-hop": { ndcgAt10: paired(180) },
    "multi-hop-inference": { hitsAt10: paired(90) },
    "long-files": { ndcgAt10: paired(60) },
    "indexing-time": {
      baseline: { buildMs: [100, 92, 104], meanEmbeddingRequests: 60 },
      candidate: { buildMs: [120, 111, 121], meanEmbeddingRequests: 72 },
    },
  };
}

function measurement(subject = candidate, reference = previous) {
  const control = tracks();
  control["whole-questions"].ndcgAt10 = {
    questions: 300,
    meanPairedDifference: -0.15,
    interval95: [-0.2, -0.1],
  };
  return {
    schemaVersion: 1,
    kind: "measurement",
    candidateVersion: subject.version,
    candidateCommit: "4".repeat(40),
    candidateDigest: subject.digest,
    baselineVersion: reference.version,
    baselineCommit: reference.sha,
    baselineDigest: reference.digest,
    measuredAt: "2026-12-26T08:30:00Z",
    models: [{ role: "embedding", id: "embedding-model-1" }],
    datasets: [{ name: "evaluation-data", sha256: "d".repeat(64) }],
    toolCommit: "5".repeat(40),
    tracks: tracks(),
    negativeControl: { commit: "6".repeat(40), digest: "e".repeat(64), tracks: control },
  };
}

function waiver(subject = candidate, measured = previous) {
  return {
    schemaVersion: 1,
    kind: "waiver",
    candidateVersion: subject.version,
    candidateDigest: subject.digest,
    lastMeasuredVersion: measured.version,
    reason: "Synthetic urgent fix for a severe customer defect",
    approvalReference,
  };
}

function harness({ records = [], equal = false, missingTag, versions } = {}) {
  const commitToRelease = new Map(
    [older, baseline, previous, equal ? { ...candidate, digest: previous.digest } : candidate].map(
      (release) => [release.sha, release],
    ),
  );
  const recordsByFile = new Map(
    records.map(([release, record]) => [
      `${release.sha}:${evidencePath(release.digest)}`,
      JSON.stringify(record),
    ]),
  );
  const io = {
    commit: (ref) => {
      if (ref === "HEAD") return candidate.sha;
      const release = [older, baseline, previous].find(
        (entry) => ref === `refs/tags/v${entry.version}`,
      );
      if (release === undefined || release.version === missingTag) throw new Error("missing tag");
      return release.sha;
    },
    digest: (sha) => commitToRelease.get(sha).digest,
    file: (sha, path) => {
      if (path === "package.json")
        return JSON.stringify({ name, version: commitToRelease.get(sha).version });
      if (path === "release-impact.catalog.json") return "{}";
      if (path === "scripts/check-release-search-quality.mjs") return "// installed gate";
      return recordsByFile.get(`${sha}:${path}`);
    },
    records: (sha) =>
      [...recordsByFile.entries()]
        .filter(([key]) => key.startsWith(`${sha}:`))
        .map(([key, text]) => ({ path: key.slice(sha.length + 1), text })),
    versions:
      versions ??
      (() =>
        JSON.stringify([
          candidate.version,
          "1.15.0-beta.0",
          baseline.version,
          previous.version,
          older.version,
        ])),
    verifyWaiverApproval: vi.fn(async () => true),
  };
  return io;
}

describe("release search comparison", () => {
  it("uses the highest lower stable version even after npm has the candidate", async () => {
    const io = harness({ records: [[candidate, measurement()]] });
    const check = await checkReleaseSearchQuality({ io });
    expect(check.kind).toBe("measured");
    expect(check.message).toContain(previous.version);
  });

  it("does not need a measurement when the digest is unchanged", async () => {
    await expect(
      checkReleaseSearchQuality({ io: harness({ equal: true }) }),
    ).resolves.toMatchObject({
      kind: "unchanged",
    });
  });

  it("refuses ambiguous or malformed evidence before applying the unchanged shortcut", async () => {
    const alternate = { ...previous, digest: "9".repeat(64) };
    const ambiguous = harness({
      equal: true,
      records: [
        [previous, waiver(previous, baseline)],
        [alternate, measurement(alternate, baseline)],
      ],
    });
    await expect(checkReleaseSearchQuality({ io: ambiguous })).rejects.toThrow(
      "more than one search record",
    );
    const malformed = harness({ equal: true, records: [[previous, {}]] });
    await expect(checkReleaseSearchQuality({ io: malformed })).rejects.toThrow("unknown kind");
  });

  it("blocks changed search without a committed result", async () => {
    await expect(checkReleaseSearchQuality({ io: harness() })).rejects.toThrow(
      "measurement needed",
    );
  });

  it.each([
    [
      "candidate digest",
      { candidateDigest: "7".repeat(64) },
      "does not match the candidate digest",
    ],
    ["baseline version", { baselineVersion: baseline.version }, "must name baseline"],
    ["baseline commit", { baselineCommit: baseline.sha }, "must name baseline"],
    ["baseline digest", { baselineDigest: baseline.digest }, "must name baseline"],
  ])("rejects a matching filename with the wrong %s", async (_label, patch, message) => {
    const io = harness({ records: [[candidate, { ...measurement(), ...patch }]] });
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(message);
  });

  it.each([
    ["is worse", { meanPairedDifference: -0.2, interval95: [-0.3, -0.1] }, "measured worse"],
    ["has too few questions", { questions: 1 }, "questions"],
  ])("judges the candidate's record in full and refuses one that %s", async (_l, patch, why) => {
    const record = measurement();
    Object.assign(record.tracks["whole-questions"].ndcgAt10, patch);
    const io = harness({ records: [[candidate, record]] });
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(why);
  });

  it("judges a record of unchanged search in full too", async () => {
    const same = { ...candidate, digest: previous.digest };
    const record = measurement(same, previous);
    record.tracks["whole-questions"].ndcgAt10.questions = 1;
    const io = harness({ equal: true, records: [[same, record]] });
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow("questions");
  });

  it("does not call an unpublished candidate published", async () => {
    const io = harness({ versions: () => JSON.stringify([previous.version]) });
    const refused = checkReleaseSearchQuality({ io });
    await expect(refused).rejects.toThrow("measurement needed");
    await expect(refused).rejects.not.toThrow("already on npm");
  });

  it("says when the unmeasured candidate is already on npm", async () => {
    await expect(checkReleaseSearchQuality({ io: harness() })).rejects.toThrow("already on npm");
  });

  it("fails closed when the registry or baseline tag is unavailable", async () => {
    const unavailable = vi.fn(() => {
      throw new Error("registry unavailable");
    });
    await expect(
      checkReleaseSearchQuality({ io: harness({ versions: unavailable }) }),
    ).rejects.toThrow("registry unavailable");
    await expect(
      checkReleaseSearchQuality({ io: harness({ missingTag: previous.version }) }),
    ).rejects.toThrow("baseline tag v1.13.0 is missing or unreadable");
    const execFailure = () => {
      throw new Error("private subprocess error");
    };
    expect(() => readNpmSearchVersions(process.cwd(), execFailure)).toThrow(
      "could not read the public npm version list",
    );
  });

  it.each([
    ["<not JSON>", "valid version JSON"],
    ["{}", "did not return a version list"],
    ['["1.13.0", "bogus"]', "malformed version"],
    ['["1.13.0", "1.13.0"]', "did not return a version list"],
    ["[]", "no earlier stable"],
    ['["1.14.0", "1.13.1-beta.0"]', "no earlier stable"],
  ])("refuses an unavailable stable baseline from %s", async (versions, message) => {
    await expect(
      checkReleaseSearchQuality({ io: harness({ versions: () => versions }) }),
    ).rejects.toThrow(message);
  });

  it("asks npm for a fresh list and removes the cache it used", () => {
    let cache;
    const execute = vi.fn((_command, args) => {
      cache = args.find((arg) => arg.startsWith("--cache=")).slice("--cache=".length);
      expect(existsSync(cache)).toBe(true);
      return "[]";
    });
    expect(readNpmSearchVersions(process.cwd(), execute)).toBe("[]");
    expect(execute.mock.calls[0][1]).toEqual(
      expect.arrayContaining([
        "--prefer-online",
        "--offline=false",
        "--prefer-offline=false",
        "--registry=https://registry.npmjs.org",
        "--@oscharko-dev:registry=https://registry.npmjs.org",
        "--strict-ssl=true",
      ]),
    );
    expect(existsSync(cache)).toBe(false);
  });
});

describe("measurement document", () => {
  it.each([
    [
      "one track worse",
      (result) => {
        Object.assign(result.tracks["long-files"].ndcgAt10, {
          meanPairedDifference: -0.05,
          interval95: [-0.1, -0.01],
        });
      },
      "worse in long-files",
    ],
    [
      "an unmeasured inference subgroup",
      (result) => {
        delete result.tracks["multi-hop-inference"];
      },
      "search tracks has missing",
    ],
    [
      "the wrong measure for inference",
      (result) => {
        result.tracks["multi-hop-inference"] = { ndcgAt10: paired(90) };
      },
      "multi-hop-inference must contain hitsAt10",
    ],
    [
      "inference hits lost behind stable aggregate multi-hop ranking",
      (result) => {
        result.tracks["multi-hop-inference"] = {
          hitsAt10: { questions: 90, meanPairedDifference: -0.07, interval95: [-0.12, -0.01] },
        };
      },
      "worse in multi-hop-inference",
    ],
    [
      "a missing track",
      (result) => {
        delete result.tracks["multi-hop"];
      },
      "search tracks has missing",
    ],
    [
      "too few questions",
      (result) => {
        result.tracks["identifier-alone"].hitsAt10.questions = 39;
      },
      "at least 40",
    ],
    [
      "a green negative control",
      (result) => {
        result.negativeControl.tracks = tracks();
      },
      "negative control did not measure worse",
    ],
    [
      "wrong control questions",
      (result) => {
        result.negativeControl.tracks["long-files"].ndcgAt10.questions = 61;
      },
      "different metrics or questions",
    ],
    [
      "unknown verdict",
      (result) => {
        result.tracks["multi-hop"].ndcgAt10.verdict = "pass";
      },
      "missing or unknown fields",
    ],
    [
      "hostname",
      (result) => {
        result.models[0].id = "internal.example.test";
      },
      "network location",
    ],
    [
      "path",
      (result) => {
        result.datasets[0].name = "C:\\Users\\example\\data";
      },
      "local path",
    ],
    [
      "invalid date",
      (result) => {
        result.measuredAt = "2026-02-31T08:00:00Z";
      },
      "measurement provenance",
    ],
    [
      "missing required metric",
      (result) => {
        result.tracks["identifier-in-question"] = {};
      },
      "must contain hitsAt10",
    ],
    [
      "reversed interval",
      (result) => {
        result.tracks["multi-hop"].ndcgAt10.interval95 = [0.1, 0];
      },
      "invalid mean difference or 95% interval",
    ],
    [
      "another indexing baseline",
      (result) => {
        result.negativeControl.tracks["indexing-time"].baseline.buildMs[0] = 90;
      },
      "different indexing baseline runs",
    ],
  ])("refuses %s", (_label, change, message) => {
    const report = measurement();
    change(report);
    expect(() => readSearchQualityEvidence(JSON.stringify(report))).toThrow(message);
  });

  it("refuses malformed JSON and ambiguous duplicate keys before using the values", () => {
    expect(() => readSearchQualityEvidence("{")).toThrow("not valid JSON");
    const text = JSON.stringify(waiver()).replace(
      '"reason":',
      '"re\\u0061son":"/home/example","reason":',
    );
    expect(() => readSearchQualityEvidence(text)).toThrow("duplicate object keys");
  });

  it("accepts a negative control that broke one search function and measured its tracks only", () => {
    const report = measurement();
    const broken = { questions: 40, meanPairedDifference: -0.2, interval95: [-0.3, -0.1] };
    report.negativeControl.tracks = {
      "identifier-alone": { hitsAt10: broken },
      "identifier-in-question": { hitsAt10: broken },
    };
    expect(readSearchQualityEvidence(JSON.stringify(report)).kind).toBe("measurement");
  });

  it.each([
    ["no track", {}],
    ["only indexing time", { "indexing-time": tracks()["indexing-time"] }],
    ["an unknown track", { ...measurement().negativeControl.tracks, other: {} }],
  ])("refuses a negative control with %s", (_label, controlTracks) => {
    const report = measurement();
    report.negativeControl.tracks = controlTracks;
    expect(() => readSearchQualityEvidence(JSON.stringify(report))).toThrow("negative control");
  });

  it("compares additional metrics and refuses a regression in any of them", () => {
    const report = measurement();
    report.tracks["whole-questions"].supportRecall = paired(300);
    report.negativeControl.tracks["whole-questions"].supportRecall = paired(300);
    expect(readSearchQualityEvidence(JSON.stringify(report)).kind).toBe("measurement");
    Object.assign(report.tracks["whole-questions"].supportRecall, {
      meanPairedDifference: -0.05,
      interval95: [-0.1, -0.02],
    });
    expect(() => readSearchQualityEvidence(JSON.stringify(report))).toThrow(
      "worse in whole-questions",
    );
  });

  it("requires both indexing signals to exceed 20%, respecting rounding at the boundary", () => {
    const report = measurement();
    const timings = report.tracks["indexing-time"];
    timings.baseline = { buildMs: [0.08, 0.1, 0.09], meanEmbeddingRequests: 35 / 3 };
    report.negativeControl.tracks["indexing-time"].baseline = timings.baseline;
    timings.candidate = { buildMs: [0.1, 0.108, 0.109], meanEmbeddingRequests: 14.1 };
    expect(readSearchQualityEvidence(JSON.stringify(report)).kind).toBe("measurement");
    timings.candidate = { buildMs: [0.1, 0.109, 0.11], meanEmbeddingRequests: 14 };
    expect(readSearchQualityEvidence(JSON.stringify(report)).kind).toBe("measurement");
    timings.candidate.meanEmbeddingRequests = 14.1;
    expect(() => readSearchQualityEvidence(JSON.stringify(report))).toThrow(
      "worse in indexing-time",
    );
  });
});

const equalSearch = { ...candidate, digest: previous.digest };
const earlierRecords = () => [[previous, measurement(previous, baseline)]];

describe("every refusal of the gate", () => {
  it.each([
    [
      "a baseline tag that carries another version",
      previous.sha,
      JSON.stringify({ name, version: "1.13.1" }),
      "carries a different version",
    ],
    [
      "a manifest of another package",
      candidate.sha,
      JSON.stringify({ name: "other", version: candidate.version }),
      "must name Keiko",
    ],
    ["a missing manifest", candidate.sha, undefined, "committed package.json is missing"],
  ])("refuses %s", async (_label, sha, manifest, message) => {
    const io = harness({ records: [[candidate, measurement()]] });
    const file = io.file;
    io.file = (at, path) => (at === sha && path === "package.json" ? manifest : file(at, path));
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(message);
  });

  it("refuses a result for another candidate version", async () => {
    const report = { ...measurement(), candidateVersion: "1.15.0" };
    const io = harness({ records: [[candidate, report]] });
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(
      "different candidate version or digest",
    );
  });

  it.each([
    ["a waiver", waiver(equalSearch), "does not need a waiver"],
    [
      "a measurement against another baseline",
      measurement(equalSearch, baseline),
      "must name baseline",
    ],
  ])("refuses unchanged search with %s", async (_label, report, message) => {
    const io = harness({ equal: true, records: [[equalSearch, report]] });
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(message);
  });

  it.each([
    [
      "the previous waiver",
      [
        [baseline, measurement(baseline, older)],
        [previous, waiver(previous, older)],
        [candidate, measurement(candidate, baseline)],
      ],
      "previous search waiver does not name the last measured version",
    ],
    [
      "the candidate's waiver",
      [...earlierRecords(), [candidate, waiver(candidate, baseline)]],
      "search waiver must name the last measured version",
    ],
  ])("refuses a wrong last measured version in %s", async (_label, records, message) => {
    const io = harness({ records });
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(message);
  });

  it.each([
    ["no earlier version", { version: "1.15.0", sha: "5".repeat(40), digest: older.digest }],
    ["another commit", { ...older, sha: "5".repeat(40) }],
  ])("refuses a recovery measurement whose baseline is %s", async (_label, reference) => {
    const records = [
      [baseline, measurement(baseline, reference)],
      [candidate, waiver(candidate, baseline)],
    ];
    await expect(checkReleaseSearchQuality({ io: harness({ records }) })).rejects.toThrow(
      "does not name an earlier published baseline commit",
    );
  });

  // A release before 1.11.0, so that the measurement on v1.11.0 has a baseline of its own.
  function withAncient(records) {
    const ancient = { version: "1.10.0", sha: "9".repeat(40), digest: "7".repeat(64) };
    const listed = [previous, baseline, older, ancient].map((release) => release.version);
    const io = harness({
      records: [[older, measurement(older, ancient)], ...records],
      versions: () => JSON.stringify(listed),
    });
    const commit = io.commit;
    io.commit = (ref) => (ref === "refs/tags/v1.10.0" ? ancient.sha : commit(ref));
    return io;
  }

  it("skips a waived version on the way to the last measurement", async () => {
    const io = withAncient([
      [baseline, waiver(baseline, older)],
      [candidate, waiver(candidate, older)],
    ]);
    await expect(checkReleaseSearchQuality({ io })).resolves.toMatchObject({ kind: "waived" });
  });

  it("does not look behind a release that did not have the gate yet", async () => {
    const io = withAncient([[candidate, waiver(candidate, older)]]);
    const file = io.file;
    io.file = (sha, path) =>
      sha === baseline.sha && path.startsWith("scripts/") ? undefined : file(sha, path);
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(
      "needs a published version with a committed search measurement",
    );
  });

  it("exits with 1 as a process", () => {
    const script = fileURLToPath(new URL("../check-release-search-quality.mjs", import.meta.url));
    const run = spawnSync(process.execPath, [script, "--unknown"], { encoding: "utf8" });
    expect(run.stdout).toContain("search-quality: FAIL - usage");
    expect(run.status).toBe(1);
  });
});

const set = (path, value) => (result) => {
  const keys = path.split(".");
  const last = keys.pop();
  keys.reduce((node, key) => node[key], result)[last] = value;
};

describe("every rule of the measurement document", () => {
  it.each([
    ["schemaVersion", 2, "invalid schema version"],
    ["candidateVersion", "v1.14.0", "invalid schema version"],
    ["candidateDigest", "c", "invalid schema version"],
    ["baselineVersion", "1.13.0-rc.1", "release provenance"],
    ["baselineDigest", "B".repeat(64), "release provenance"],
    ["baselineCommit", "2", "release provenance"],
    ["candidateCommit", "4", "release provenance"],
    ["toolCommit", "5", "release provenance"],
    ["measuredAt", "2026-12-26", "measurement provenance"],
    ["models", [], "measurement provenance"],
    [
      "models",
      [
        { role: "embedding", id: "a" },
        { role: "embedding", id: "b" },
      ],
      "measurement provenance",
    ],
    ["models", [{ role: "embedding", id: "a b" }], "measurement provenance"],
    ["datasets", [{ name: "data", sha256: "d" }], "measurement provenance"],
    ["tracks.identifier-in-question.hitsAt10.questions", 39, "at least 40"],
    ["tracks.whole-questions.ndcgAt10.questions", 299, "at least 300"],
    ["tracks.multi-hop-inference.hitsAt10.questions", 181, "the inference subgroup exceeds"],
    ["tracks.multi-hop-inference.hitsAt10.questions", 39, "at least 40"],
    ["tracks.multi-hop.ndcgAt10.questions", 179, "at least 180"],
    ["tracks.long-files.ndcgAt10.questions", 59, "at least 60"],
    ["tracks.multi-hop.ndcgAt10.questions", 180.5, "at least 180"],
    ["tracks.multi-hop.ndcgAt10.meanPairedDifference", "0", "invalid mean difference"],
    ["tracks.multi-hop.ndcgAt10.meanPairedDifference", -0.9, "invalid mean difference"],
    ["tracks.multi-hop.ndcgAt10.meanPairedDifference", 0.5, "invalid mean difference"],
    ["tracks.multi-hop.ndcgAt10.interval95", [-2, 0], "invalid mean difference"],
    ["tracks.multi-hop.ndcgAt10.interval95", [0], "invalid mean difference"],
    ["tracks.indexing-time.candidate.buildMs", [1, 2], "three positive build times"],
    ["tracks.indexing-time.candidate.buildMs", [1, 2, 0], "three positive build times"],
    ["tracks.indexing-time.candidate.meanEmbeddingRequests", -1, "three positive build times"],
    ["negativeControl.commit", "6", "distinct measured commit"],
    ["negativeControl.digest", "e", "distinct measured commit"],
    ["negativeControl.commit", "4".repeat(40), "distinct measured commit"],
    ["negativeControl.digest", candidate.digest, "distinct measured commit"],
    ["kind", "note", "unknown kind"],
    [
      "datasets",
      [
        { name: "data", sha256: "d".repeat(64) },
        { name: "data", sha256: "d".repeat(64) },
      ],
      "measurement provenance",
    ],
    ["datasets.0.name", "a b", "measurement provenance"],
    ["datasets.0.extra", 1, "a dataset has missing or unknown fields"],
    ["models.0.extra", 1, "a model has missing or unknown fields"],
    ["candidateVersion", "1.14.0-01", "invalid schema version"],
    ["candidateVersion", "1.14.0-a+b", "invalid schema version"],
    ["candidateVersion", "9007199254740993.0.0", "invalid schema version"],
    ["tracks.indexing-time.candidate.buildMs", "abc", "three positive build times"],
    ["tracks.indexing-time.candidate.meanEmbeddingRequests", null, "three positive build times"],
    ["negativeControl.extra", 1, "the negative control has missing or unknown fields"],
    ["negativeControl.commit", previous.sha, "distinct measured commit"],
    ["negativeControl.digest", previous.digest, "distinct measured commit"],
    ["negativeControl.tracks.whole-questions.extra", paired(300), "different metrics or questions"],
    [
      "negativeControl.tracks.indexing-time.baseline.meanEmbeddingRequests",
      61,
      "different indexing baseline runs",
    ],
  ])("refuses %s = %j", (path, value, message) => {
    const report = measurement();
    set(path, value)(report);
    expect(() => readSearchQualityEvidence(JSON.stringify(report))).toThrow(message);
  });

  it.each(["null", "[]", "7"])("refuses the record %s, which is no object", (text) => {
    expect(() => readSearchQualityEvidence(text)).toThrow("must be an object");
  });

  it("does not count a request mean that is exactly a fifth higher up to rounding", () => {
    const report = measurement();
    const timings = report.tracks["indexing-time"];
    timings.baseline = { buildMs: [100, 100, 100], meanEmbeddingRequests: 55 / 3 };
    report.negativeControl.tracks["indexing-time"].baseline = timings.baseline;
    timings.candidate = { buildMs: [130, 130, 130], meanEmbeddingRequests: 22 };
    expect(readSearchQualityEvidence(JSON.stringify(report)).kind).toBe("measurement");
  });

  it("refuses a metric name that is no identifier", () => {
    const report = measurement();
    report.tracks["multi-hop"]["recall 10"] = paired(180);
    expect(() => readSearchQualityEvidence(JSON.stringify(report))).toThrow("metric name");
  });

  it("accepts the minimum paired inference sample with its own control", () => {
    const report = measurement();
    report.tracks["multi-hop-inference"].hitsAt10 = paired(40);
    report.negativeControl.tracks["multi-hop-inference"].hitsAt10 = paired(40);
    expect(readSearchQualityEvidence(JSON.stringify(report)).kind).toBe("measurement");
  });

  it("accepts a mean that rounding leaves just outside a degenerate interval", () => {
    const report = measurement();
    Object.assign(report.tracks["multi-hop"].ndcgAt10, {
      meanPairedDifference: 1e-17,
      interval95: [0, 0],
    });
    expect(readSearchQualityEvidence(JSON.stringify(report)).kind).toBe("measurement");
  });

  it("counts a zero request baseline as grown once requests appear", () => {
    const report = measurement();
    const timings = report.tracks["indexing-time"];
    timings.baseline = { buildMs: [100, 100, 100], meanEmbeddingRequests: 0 };
    report.negativeControl.tracks["indexing-time"].baseline = timings.baseline;
    timings.candidate = { buildMs: [130, 130, 130], meanEmbeddingRequests: 1 };
    expect(() => readSearchQualityEvidence(JSON.stringify(report))).toThrow(
      "worse in indexing-time",
    );
  });

  it("does not let a slower indexing stand in for a quality control", () => {
    const report = measurement();
    const { baseline } = report.tracks["indexing-time"];
    report.negativeControl.tracks = {
      "identifier-alone": { hitsAt10: paired(40) },
      "indexing-time": {
        baseline,
        candidate: { buildMs: [900, 900, 900], meanEmbeddingRequests: 900 },
      },
    };
    expect(() => readSearchQualityEvidence(JSON.stringify(report))).toThrow("any quality track");
  });

  it.each([
    ["reason", { reason: " " }],
    ["lastMeasuredVersion", { lastMeasuredVersion: "1.13.0-rc.1" }],
    ["reason type", { reason: 5 }],
    ["a review as approval", { approvalReference: "github-pr-review:oscharko-dev/keiko#1#2" }],
    ["another repository", { approvalReference: "github-issue-comment:other/repo#1#2" }],
  ])("refuses a waiver with a wrong %s", (_label, patch) => {
    expect(() => readSearchQualityEvidence(JSON.stringify({ ...waiver(), ...patch }))).toThrow(
      "the waiver needs",
    );
  });

  it("refuses content in a key and does not print it", () => {
    const key = "/home/someone/secret";
    const text = JSON.stringify({ ...waiver(), [key]: "x" });
    expect(() => readSearchQualityEvidence(text)).toThrow(/a key of/u);
    expect(() => readSearchQualityEvidence(text)).not.toThrow(key);
  });

  it.each(["candidateVersion", "candidateDigest"])(
    "does not identify an earlier record without %s",
    (field) => {
      const text = JSON.stringify({ ...waiver(), [field]: undefined });
      expect(() => readSearchQualityIdentity(text)).toThrow();
    },
  );

  it("names the field that holds refused content", () => {
    expect(() =>
      readSearchQualityEvidence(JSON.stringify({ ...waiver(), reason: "see path=/home/x/y" })),
    ).toThrow("in reason");
  });
});

describe("emergency waiver", () => {
  const established = [previous, measurement(previous, baseline)];
  const waived = [previous, waiver(previous, baseline)];
  const earlier = [baseline, measurement(baseline, older)];

  it("requires a real owner approval and prints the unmeasured state in the run and its summary", async () => {
    const io = harness({ records: [established, [candidate, waiver()]] });
    const dir = mkdtempSync(join(tmpdir(), "keiko-search-summary-"));
    const summary = join(dir, "summary");
    const log = vi.fn();
    try {
      expect(
        await runSearchQualityCommand([], { io, env: { GITHUB_STEP_SUMMARY: summary }, log }),
      ).toBe(0);
      expect(log).toHaveBeenCalledWith(expect.stringContaining("search quality was not measured"));
      expect(readFileSync(summary, "utf8")).toContain("search quality was not measured");
      expect(io.verifyWaiverApproval).toHaveBeenCalledWith(
        waiver(),
        "{}",
        expect.objectContaining({ name }),
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it.each([{ candidateVersion: "1.15.0" }, { candidateDigest: "8".repeat(64) }])(
    "refuses a waiver for another candidate (%j)",
    async (patch) => {
      const io = harness({ records: [established, [candidate, { ...waiver(), ...patch }]] });
      await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(
        /candidate (?:version or )?digest/u,
      );
      expect(io.verifyWaiverApproval).not.toHaveBeenCalled();
    },
  );

  it("refuses without owner approval or without a measured recovery baseline", async () => {
    const io = harness({ records: [established, [candidate, waiver()]] });
    io.verifyWaiverApproval.mockResolvedValue(false);
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(
      "lacks the release owner's recorded approval",
    );
    await expect(
      checkReleaseSearchQuality({ io: harness({ records: [[candidate, waiver()]] }) }),
    ).rejects.toThrow("needs a published version with a committed search measurement");
  });

  it("refuses consecutive waivers and requires a full result even when search is unchanged", async () => {
    const io = harness({ records: [earlier, waived, [candidate, waiver()]] });
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow("cannot follow a waiver");
    const equal = harness({ equal: true, records: [earlier, waived] });
    await expect(checkReleaseSearchQuality({ io: equal })).rejects.toThrow("against v1.12.0");
  });

  it("cannot clear a prerelease", async () => {
    const report = waiver({ version: "1.15.0-beta.1", digest: candidate.digest });
    const io = harness({ records: [established, [candidate, report]] });
    const file = io.file;
    io.file = (sha, path) =>
      sha === candidate.sha && path === "package.json"
        ? JSON.stringify({ name, version: "1.15.0-beta.1" })
        : file(sha, path);
    io.versions = () => JSON.stringify([previous.version, baseline.version]);
    await expect(checkReleaseSearchQuality({ io })).rejects.toThrow("cannot clear a prerelease");
  });

  it("does not judge an earlier release's record again by today's rules", async () => {
    const old = measurement(previous, baseline);
    delete old.negativeControl;
    old.tracks = {};
    const io = harness({
      records: [
        [previous, old],
        [candidate, measurement()],
      ],
    });
    await expect(checkReleaseSearchQuality({ io })).resolves.toMatchObject({ kind: "measured" });
  });

  it("reports what is missing and lets the release pass while the switch is off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-search-notice-"));
    const summary = join(dir, "summary.md");
    try {
      const log = vi.fn();
      const env = { GITHUB_STEP_SUMMARY: summary };
      const options = { io: harness(), env, log, blocks: false };
      expect(await runSearchQualityCommand([], options)).toBe(0);
      const notice = expect.stringContaining("NOTICE - measurement needed for v1.14.0");
      expect(log).toHaveBeenCalledWith(notice);
      expect(readFileSync(summary, "utf8")).toContain("The release is not stopped.");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("annotates the notice in a workflow and survives an unwritable summary", async () => {
    const log = vi.fn();
    const env = { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: "/nowhere/summary.md" };
    const options = { io: harness(), env, log, blocks: false };
    expect(await runSearchQualityCommand([], options)).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^::warning title=Search quality::/u));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("could not write"));
  });

  it("exits with 1 when it refuses, and prints the reason", async () => {
    const log = vi.fn();
    const options = { io: harness(), env: {}, log, blocks: true };
    expect(await runSearchQualityCommand([], options)).toBe(1);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("search-quality: FAIL"));
    expect(await runSearchQualityCommand(["--skip"], { io: harness(), env: {}, log })).toBe(1);
    expect(
      await runSearchQualityCommand(["--digest", "x"], { io: { digest: () => "d" }, log }),
    ).toBe(0);
  });

  it("finds historical waivers and measurements even after a source inventory change", async () => {
    const oldPrevious = { ...previous, digest: "9".repeat(64) };
    const oldBaseline = { ...baseline, digest: "0".repeat(64) };
    const archived = [
      [oldBaseline, measurement(oldBaseline, older)],
      [oldPrevious, waiver(oldPrevious, oldBaseline)],
    ];
    const equal = harness({ equal: true, records: archived });
    await expect(checkReleaseSearchQuality({ io: equal })).rejects.toThrow("against v1.12.0");
    const measured = harness({
      records: [...archived, [candidate, measurement(candidate, baseline)]],
    });
    await expect(checkReleaseSearchQuality({ io: measured })).resolves.toMatchObject({
      kind: "measured",
    });
  });

  it("refuses a relative location in a committed waiver reason", () => {
    expect(() =>
      readSearchQualityEvidence(
        JSON.stringify({
          ...waiver(),
          reason: "Synthetic fixture mentioning ./local-run.",
        }),
      ),
    ).toThrow("local path");
  });

  it("accepts a measured recovery only against the last measured version", async () => {
    const io = harness({
      records: [earlier, waived, [candidate, measurement(candidate, baseline)]],
    });
    await expect(checkReleaseSearchQuality({ io })).resolves.toMatchObject({ kind: "measured" });
    const wrong = harness({ records: [earlier, waived, [candidate, measurement()]] });
    await expect(checkReleaseSearchQuality({ io: wrong })).rejects.toThrow(
      "must name baseline v1.12.0",
    );
  });
});

function actualCatalogFixture(change = () => undefined) {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  const catalog = JSON.parse(
    readFileSync(new URL("../../release-impact.catalog.json", import.meta.url), "utf8"),
  );
  const entry = catalog.entries.find(
    (row) => row.packageVersion === manifest.version && row.distTag === "latest",
  );
  entry.releaseNoteCategory = "fixes";
  entry.releaseNotePriority = "high";
  entry.review.approvalReference = approvalReference;
  change(entry, catalog);
  return { manifest, catalogText: JSON.stringify(catalog) };
}

describe("a waiver approval refers to an actual owner-recorded decision", () => {
  const record = waiver();
  const marker = `Approve search-quality waiver ${candidate.version} ${candidate.digest} ${sha256(record.reason)}`;
  const url = "https://api.github.com/repos/oscharko-dev/Keiko/issues/comments/54321";
  const comment = {
    id: 54321,
    user: { login: "oscharko" },
    body: marker,
    issue_url: "https://api.github.com/repos/oscharko-dev/Keiko/issues/42",
    created_at: "2026-12-26T08:00:00Z",
    updated_at: "2026-12-26T08:00:00Z",
  };
  const answer = (patch) =>
    vi.fn(async () => ({ ok: true, json: async () => ({ ...comment, ...patch }) }));

  it.each([
    ["the exact comment", {}, true],
    ["another author", { user: { login: "someone-else" } }, false],
    ["another comment", { id: 1 }, false],
    ["another issue", { issue_url: comment.issue_url.replace("/42", "/43") }, false],
    ["no issue", { issue_url: undefined }, false],
    ["an edited comment", { updated_at: "2026-12-26T09:00:00Z" }, false],
    ["no body", { body: null }, false],
    ["a quoted example", { body: `\`\`\`text\n${marker}\n\`\`\`` }, false],
    ["another digest", { body: marker.replace(candidate.digest, previous.digest) }, false],
  ])("judges %s", async (_label, patch, expected) => {
    const { manifest, catalogText } = actualCatalogFixture();
    const fetch = answer(patch);
    expect(await verifyWaiverApproval(record, catalogText, manifest, fetch)).toBe(expected);
    expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: "error" }));
  });

  it.each([
    ["a refused request", async () => ({ ok: false, status: 403 }), "(HTTP 403)"],
    [
      "an unreachable service",
      async () => {
        throw new Error("offline");
      },
      "could not verify",
    ],
  ])("says that it could not read the approval on %s", async (_label, fetch, message) => {
    const { manifest, catalogText } = actualCatalogFixture();
    await expect(verifyWaiverApproval(record, catalogText, manifest, fetch)).rejects.toThrow(
      message,
    );
  });

  it.each([
    ["no such catalog entry", (entry) => (entry.review.approvalReference += "1")],
    ["a feature entry", (entry) => (entry.releaseNoteCategory = "new-features")],
    ["a minor fix", (entry) => (entry.releaseNotePriority = "medium")],
    ["an invalid catalog", (_entry, catalog) => (catalog.schemaVersion = 99)],
    [
      "an entry of another version",
      (entry, catalog) => {
        const other = catalog.entries.find(
          (row) =>
            row.packageName === entry.packageName && row.packageVersion !== entry.packageVersion,
        );
        Object.assign(other, { releaseNoteCategory: "fixes", releaseNotePriority: "high" });
        other.review = { ...other.review, approvalReference };
        entry.review.approvalReference += "1";
      },
    ],
    [
      "a correction entry",
      (entry, catalog) => {
        catalog.entries.push({
          ...entry,
          id: `${entry.id}-correction`,
          correctionOf: entry.id,
          correctionRationale: "Synthetic correction",
          releaseNoteBullets: ["Synthetic corrected note"],
          review: { ...entry.review },
        });
        entry.review.approvalReference += "1";
      },
    ],
  ])("refuses a waiver that the catalog does not carry: %s", async (_label, change) => {
    const { manifest, catalogText } = actualCatalogFixture(change);
    const fetch = answer({});
    expect(await verifyWaiverApproval(record, catalogText, manifest, fetch)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["GH_TOKEN first", "gh-synthetic", "actions-synthetic", "Bearer gh-synthetic"],
    ["GITHUB_TOKEN otherwise", undefined, "actions-synthetic", "Bearer actions-synthetic"],
    ["no header without a token", undefined, undefined, undefined],
  ])("sends %s", async (_label, gh, actions, authorization) => {
    const { manifest, catalogText } = actualCatalogFixture();
    const fetch = answer({});
    vi.stubEnv("GH_TOKEN", gh);
    vi.stubEnv("GITHUB_TOKEN", actions);
    try {
      await verifyWaiverApproval(record, catalogText, manifest, fetch);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe(authorization);
  });

  it("refuses an unreadable catalog", async () => {
    await expect(verifyWaiverApproval(record, "{", {}, answer({}))).rejects.toThrow("unreadable");
  });
});
