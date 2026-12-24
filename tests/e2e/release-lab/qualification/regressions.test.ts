import { expect, it } from "vitest";
import { inventory } from "../../../../scripts/testing/release-lab/qualification/selection.mjs";
import {
  candidateProof,
  findingReport,
  rejectStaleCalibration,
} from "../../../../scripts/testing/release-lab/qualification/regressions.mjs";

const title = "uf-4757 PDF control";
const spec = "user-findings.spec.ts";
const goal = { id: "J16", userFindings: [4757], cases: [{ title, spec }] };
const catalogue = { journeys: [goal] };
const candidate = {
  id: "active",
  file: spec,
  line: 10,
  column: 1,
  title,
  tests: [{ projectName: "chromium", expectedStatus: "passed" }],
};
const all = { errors: [], suites: [{ title: spec, specs: [candidate] }] };
const [id] = inventory(all).keys();
const receipt = {
  arch: process.arch,
  model: "mock-loopback",
  browser: "chromium",
  issue: 4757,
  kind: "pdf-regression",
  labVersion: "one",
  schemaVersion: 1,
  platform: process.platform,
  passed: true,
  negativeControl: "passed",
  status: "passed",
  id,
  affected: {
    version: "1.5.15",
    from: "npm",
    sha256: "a".repeat(64),
    payloadSha256: "c".repeat(64),
    integrity: "sha512-" + "a".repeat(86) + "==",
  },
  fixed: {
    version: "1.5.18",
    from: "npm",
    sha256: "b".repeat(64),
    payloadSha256: "d".repeat(64),
    integrity: "sha512-" + "b".repeat(86) + "==",
  },
};

function observed(passed: boolean): { id: string; passed: boolean } {
  const test = {
    projectName: "chromium",
    expectedStatus: "passed",
    status: passed ? "expected" : "unexpected",
    results: [{ status: passed ? "passed" : "failed", retry: 0, errors: [], workerIndex: 0 }],
  };
  const executed = { ...candidate, ok: passed, tests: [test] };
  const stats = { expected: Number(passed), unexpected: Number(!passed), skipped: 0, flaky: 0 };
  return candidateProof(all, all, {
    exitCode: passed ? 0 : 1,
    report: { errors: [], stats, suites: [{ title: spec, specs: [executed] }] },
  });
}
it("rejects a calibrated but failing candidate including the affected release and a discovery-only run", () => {
  for (const proof of [observed(false), undefined, { id: "another-case", passed: true }]) {
    expect(findingReport(catalogue, all, [receipt], "one", proof)[0]).toMatchObject({
      calibrated: true,
      candidatePassed: false,
      proved: false,
    });
  }
  expect(findingReport(catalogue, all, [], "one", observed(true))[0]).toMatchObject({
    calibrated: false,
    candidatePassed: true,
    proved: false,
  });
});

it("LAB-0135 requires the affected goal to reference the calibrated active title", () => {
  expect(findingReport(catalogue, all, [receipt], "one", observed(true))).toEqual([
    { issue: 4757, named: true, calibrated: true, candidatePassed: true, proved: true },
  ]);
  const detached = { journeys: [{ ...goal, cases: [] }] };
  expect(findingReport(detached, all, [receipt], "one", observed(true))).toEqual([
    { issue: 4757, named: false, calibrated: false, candidatePassed: false, proved: false },
  ]);
  const added = { journeys: [goal, { id: "J34", userFindings: [4620], cases: [] }] };
  expect(findingReport(added, all, [receipt], "one")[1]?.proved).toBe(false);
  expect(findingReport(catalogue, all, [], "one")[0]?.proved).toBe(false);
});
it("denies calibration credit for an older instrument or undetected affected release", () => {
  expect(() => findingReport(catalogue, all, [receipt], "two")).toThrow(/stale/u);
  expect(() =>
    findingReport(catalogue, all, [{ ...receipt, negativeControl: "failed" }], "one"),
  ).toThrow(/unproved/u);
  expect(() => findingReport(catalogue, all, [receipt, receipt], "one")).toThrow(/extraneous/u);
});

it("claims a passed calibration control only when a stale receipt was refused", async () => {
  const stale: string[] = [];
  const refuse = (receipts: readonly { labVersion: string }[]): never => {
    stale.push(...receipts.map(({ labVersion }) => labVersion));
    throw new Error("stale-calibration");
  };
  await expect(rejectStaleCalibration([receipt], refuse)).resolves.toBe("passed");
  expect(stale).toEqual(["one-old"]);
  await expect(rejectStaleCalibration([receipt], () => [])).rejects.toThrow(
    "desktop-control-undetected",
  );
  await expect(rejectStaleCalibration([], refuse)).resolves.toBe("none");
  expect(stale).toHaveLength(1);
});
