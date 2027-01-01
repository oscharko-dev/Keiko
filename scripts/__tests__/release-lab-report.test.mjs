import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { runReleaseLab } from "../testing/release-lab/run.mjs";

const catalogue = JSON.parse(
  readFileSync(new URL("../../tests/e2e/journeys/catalogue.json", import.meta.url), "utf8"),
);
const reference = catalogue.journeys
  .flatMap((journey) => journey.cases)
  .find((entry) => !entry.title.includes("${"));

function run(status, errors = [], otherStatus = "expected", runnerStatus = 0) {
  const out = mkdtempSync(join(tmpdir(), "lab-result-"));
  try {
    const code = runReleaseLab(["--out", out, "--grep", "selected"], {
      prepare: () => ({ productVersion: "1.0.0", from: "checkout" }),
      play(_run, path) {
        const specs = [
          { file: "other.spec.ts", title: "other", tests: [{ status: otherStatus }] },
          { file: reference.spec, title: reference.title, tests: [{ status }] },
        ];
        writeFileSync(path, JSON.stringify({ specs, errors }));
        return { status: runnerStatus };
      },
    });
    const result = JSON.parse(readFileSync(join(out, "result.json"), "utf8"));
    return { code, result, summary: readFileSync(join(out, "summary.md"), "utf8") };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

it.each([
  ["expected", 0],
  ["unexpected", 1],
  ["flaky", 1],
  ["skipped", 2],
])("records the verdict, environment and journey totals for %s", (status, exit) => {
  const { code, result, summary } = run(status);
  expect(code).toBe(exit);
  expect(result.trustworthy).toBe(exit !== 2);
  expect(new Date(result.date).toISOString()).toBe(result.date);
  expect(result.nodeVersion).toBe(process.version);
  expect(result.os).toContain(process.platform);
  expect(result.playwrightVersion).toMatch(/^\d+\.\d+\./u);
  expect(Object.values(result.journeyCounts).reduce((a, b) => a + b, 0)).toBe(
    catalogue.journeys.length,
  );
  expect(result.journeyCounts.red > 0).toBe(exit === 1);
  expect(summary.includes("## Failures")).toBe(exit === 1);
  if (exit === 1) expect(summary).toContain(reference.title);
});

it("counts runner errors without copying the error body", () => {
  const { code, result, summary } = run("expected", [{ message: "private details" }]);
  expect(code).toBe(2);
  expect(result.trustworthy).toBe(false);
  expect(summary).toContain("## Failures");
  expect(JSON.stringify(result) + summary).not.toContain("private details");
});

it("invalidates earlier evidence when installation throws", () => {
  const out = mkdtempSync(join(tmpdir(), "lab-preparation-"));
  try {
    const path = join(out, "result.json");
    writeFileSync(path, JSON.stringify({ trustworthy: true }));
    expect(() =>
      runReleaseLab(["--out", out], {
        prepare() {
          throw new Error("installation failed");
        },
      }),
    ).toThrow("installation failed");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ trustworthy: false });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

it("lists every runner failure even alongside a global error and a catalogue failure", () => {
  const { summary } = run("unexpected", [{ message: "private details" }], "flaky");
  expect(summary).toContain(reference.title);
  expect(summary).toContain("- Runner totals: 1 failed, 1 flaky");
  expect(summary).toContain("flaky");
  expect(summary).not.toContain("private details");
});

it("invalidates apparently green output from an interrupted runner", () => {
  const { code, result } = run("expected", [], "expected", null);
  expect(code).toBe(2);
  expect(result.trustworthy).toBe(false);
});
