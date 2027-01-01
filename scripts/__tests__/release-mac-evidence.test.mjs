import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { hostedDigest } from "../check-published-mac-root.mjs";
import { macEvidenceRoute, SIGNED_ADMISSION_JOB } from "../lib/mac-evidence.mjs";

const workflow = (name) =>
  parse(readFileSync(resolve(import.meta.dirname, "../../.github/workflows", name), "utf8"));
const release = workflow("release.yml");

/** Evaluates a job condition of release.yml for the given upstream results. */
function runs(job, needs) {
  const source = release.jobs[job].if
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replaceAll("!cancelled()", "true")
    .replaceAll("startsWith(github.ref, 'refs/tags/v')", "true")
    .replace(/needs\.([a-z-]+)\./gu, 'needs["$1"].')
    .replace(/outputs\.([a-z-]+)/gu, 'outputs?.["$1"]');
  return new Function("needs", `return (${source});`)(needs);
}

const authorized = (route, proven = {}) => ({
  authorize: { result: "success", outputs: { "mac-evidence": route, ...proven } },
});

function publishes({ route, admission, shape, boundary, proven }) {
  return runs("publish", {
    ...authorized(route, proven),
    "mac-admission": { result: admission },
    "qualify-customer-shape": { result: shape },
    "native-boundary": { result: boundary },
  });
}

describe("one route of Mac evidence per release", () => {
  it("defaults to signed and refuses any other name", () => {
    expect(macEvidenceRoute(undefined)).toBe("signed");
    expect(macEvidenceRoute("")).toBe("signed");
    expect(macEvidenceRoute("hosted")).toBe("hosted");
    expect(() => macEvidenceRoute("both")).toThrow("must be signed or hosted");
    expect(() => macEvidenceRoute("Signed")).toThrow("must be signed or hosted");
  });

  it("runs only the jobs of the chosen route", () => {
    expect(runs("mac-admission", authorized("signed"))).toBe(true);
    expect(runs("qualify-customer-shape", authorized("signed"))).toBe(false);
    expect(runs("native-boundary", authorized("signed"))).toBe(false);
    expect(runs("mac-admission", authorized("hosted"))).toBe(false);
    expect(runs("qualify-customer-shape", authorized("hosted"))).toBe(true);
    expect(runs("native-boundary", authorized("hosted"))).toBe(true);
    expect(runs("native-boundary", authorized("hosted", { "native-boundary": "proven" }))).toBe(
      false,
    );
  });

  it("publishes on exactly one complete route", () => {
    const results = ["success", "failure", "skipped", "cancelled"];
    const allowed = [];
    for (const route of ["signed", "hosted", ""])
      for (const admission of results)
        for (const shape of results)
          for (const boundary of results)
            if (publishes({ route, admission, shape, boundary }))
              allowed.push([route, admission, shape, boundary].join(" "));
    expect(allowed).toEqual(["signed success skipped skipped", "hosted skipped success success"]);
  });

  it("accepts a proven hosted check only on the hosted route", () => {
    const proven = { "customer-shape": "proven", "native-boundary": "proven" };
    const skipped = { admission: "skipped", shape: "skipped", boundary: "skipped", proven };
    expect(publishes({ route: "hosted", ...skipped })).toBe(true);
    expect(publishes({ route: "signed", ...skipped })).toBe(false);
  });

  it("runs the native npm admission on the Macs only when they are the evidence", () => {
    const matrix = workflow("coding-workbench-customer-shape.yml").jobs["qualify-npm-runtime"]
      .strategy.matrix.include;
    expect(matrix).toContain(
      "inputs.qualify_npm_runtime && vars.KEIKO_RELEASE_MAC_EVIDENCE != 'hosted'",
    );
  });
});

describe("the publisher's own reading of the release run", () => {
  const source = readFileSync(resolve(import.meta.dirname, "../release-publish.mjs"), "utf8");

  it("takes the route from the run and never a fixed one", () => {
    expect(source).not.toMatch(/signedAdmission: true/u);
  });
});

describe("the published audit of a release without signed statements", () => {
  const sha = "a".repeat(40);
  const head = "b".repeat(40);
  const merge = "c".repeat(40);
  const base = "d".repeat(40);
  const repository = "owner/repo";
  const release = { id: 7, head_branch: "v1.2.3", head_sha: sha };
  const pull = {
    number: 5,
    merged_at: "2026-12-29T00:00:00Z",
    merge_commit_sha: sha,
    base: { ref: "dev" },
    head: { sha: head, repo: { full_name: repository } },
  };

  const admissionJob = (conclusion, attempt = 1) => ({
    name: SIGNED_ADMISSION_JOB,
    conclusion,
    run_attempt: attempt,
  });
  const publisherJob = (conclusion, attempt = 1) => ({
    name: "Publish to npm",
    run_attempt: attempt,
    steps: [{ name: "Publish package", conclusion }],
  });

  function github({
    runs = [release],
    admission = "skipped",
    jobs = [admissionJob(admission), publisherJob("success")],
    parents = [base, head],
  } = {}) {
    const answers = [
      [/release\.yml\/runs/u, { workflow_runs: runs }],
      [/runs\/7\/jobs/u, { jobs }],
      [new RegExp(`commits/${sha}/pulls$`, "u"), [pull]],
      [new RegExp(`commits/(${sha}|${head})$`, "u"), { commit: { tree: { sha: "e".repeat(40) } } }],
      [new RegExp(`commits/${merge}$`, "u"), { parents: parents.map((id) => ({ sha: id })) }],
      [/compare\//u, { merge_base_commit: { sha: base } }],
    ];
    const certificate = [
      { verificationResult: { signature: { certificate: { sourceRepositoryDigest: merge } } } },
    ];
    return (args) => {
      if (args[0] === "attestation") return { status: 0, stdout: JSON.stringify(certificate) };
      const found = answers.find(([path]) => path.test(args.at(-1)));
      return found
        ? { status: 0, stdout: JSON.stringify(found[1]) }
        : { status: 1, stdout: "", stderr: "HTTP 404" };
    };
  }

  const read = (runGh) =>
    hostedDigest({ runGh, repository, sha, tag: "v1.2.3", path: "k.tgz", measured: "digest" });

  it("accepts the attested bytes of a release that took the hosted route", () => {
    expect(read(github())).toBe("digest");
  });

  it("judges the attempt that wrote to npm, not an earlier red signed one", () => {
    const jobs = [admissionJob("failure"), admissionJob("skipped", 2), publisherJob("success", 2)];
    expect(read(github({ jobs }))).toBe("digest");
  });

  it("does not let a later attempt relabel a signed publication", () => {
    const jobs = [admissionJob("success"), publisherJob("success"), admissionJob("skipped", 2)];
    expect(() => read(github({ jobs }))).toThrow("no authenticated reference");
  });

  it("refuses when nothing wrote to npm", () => {
    const jobs = [admissionJob("skipped"), publisherJob("skipped")];
    expect(() => read(github({ jobs }))).toThrow("no authenticated reference");
  });

  // Vitest resolves a missing named import to undefined; only node itself refuses to load it.
  it("loads under node", () => {
    const script = resolve(import.meta.dirname, "../check-published-mac-root.mjs");
    const run = spawnSync(process.execPath, [script, "not-a-tag"], { encoding: "utf8" });
    expect(run.stderr).toContain("expected a stable npm version");
  });

  it.each([
    ["took the signed route", { admission: "success" }],
    ["failed the signed route", { admission: "failure" }],
    ["has no release run", { runs: [] }],
    ["ran for another commit", { runs: [{ ...release, head_sha: head }] }],
  ])("refuses when the tag %s", (_name, change) => {
    expect(() => read(github(change))).toThrow("no authenticated reference");
  });

  it("refuses bytes attested for another head", () => {
    expect(() => read(github({ parents: [base, base] }))).toThrow(
      "did not merge the released head",
    );
  });
});

// GitHub checks every job of a called workflow, skipped ones too, and starts nothing when one asks
// for more than the calling job grants.
describe("permissions of local reusable workflows", () => {
  const LEVELS = { none: 0, read: 1, write: 2 };
  const directory = resolve(import.meta.dirname, "../../.github/workflows");
  const calls = readdirSync(directory)
    .filter((file) => file.endsWith(".yml"))
    .flatMap((file) => {
      const caller = workflow(file);
      return Object.entries(caller.jobs ?? {})
        .filter(([, job]) => job.uses?.startsWith("./.github/workflows/"))
        .map(([id, job]) => [
          `${file} ${id}`,
          job.permissions ?? caller.permissions,
          job.uses.slice("./.github/workflows/".length),
        ]);
    });

  it.each(calls)("%s grants what every called job asks for", (_name, granted, file) => {
    const called = workflow(file);
    const missing = Object.values(called.jobs).flatMap((job) =>
      Object.entries(job.permissions ?? called.permissions ?? {})
        .filter(([scope, level]) => LEVELS[level] > LEVELS[granted?.[scope] ?? "none"])
        .map(([scope, level]) => `${scope}: ${level}`),
    );
    expect([...new Set(missing)]).toEqual([]);
  });
});
