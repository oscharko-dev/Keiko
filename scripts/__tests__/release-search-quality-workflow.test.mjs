import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { parse } from "yaml";

import { runReleaseImpactCheck } from "../check-release-impact.mjs";
import { runReleasePrEvidence } from "../check-release-pr-evidence.mjs";

function workflow(file) {
  return parse(readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), "utf8"));
}

describe("search quality runs on the product release", () => {
  it("runs in the publish job before dependency installation and every product publish step", () => {
    const { steps } = workflow("release.yml").jobs.publish;
    const gate = steps.findIndex(
      (step) => step.run === "node scripts/check-release-search-quality.mjs",
    );
    const install = steps.findIndex((step) => step.name === "Install dependencies");
    const publish = steps.findIndex((step) => step.name === "Publish package");

    expect(gate).toBeGreaterThan(0);
    expect(gate).toBeLessThan(install);
    expect(gate).toBeLessThan(publish);
    expect(steps[0].with["fetch-depth"]).toBe(0);
    expect(steps[gate].if).toBeUndefined();
    expect(steps[gate]["continue-on-error"]).toBeUndefined();
    expect(steps[publish].if).toBeUndefined();
    expect(steps[publish].run).toMatch(/^npm run release:publish /u);
  });

  it.each(["request", "publish"])(
    "runs the gate of the %s job unconditionally, with its token and before any publish",
    (name) => {
      const job = workflow("release.yml").jobs[name];
      const gate = job.steps.findIndex(
        (step) => step.run === "node scripts/check-release-search-quality.mjs",
      );
      expect(gate).toBeGreaterThan(0);
      expect(job["continue-on-error"]).toBeUndefined();
      expect(job.steps[gate].if).toBeUndefined();
      expect(job.steps[gate]["continue-on-error"]).toBeUndefined();
      expect(job.steps[gate].env).toEqual({ GITHUB_TOKEN: "${{ github.token }}" });
      const before = job.steps.slice(0, gate).map((step) => step.run ?? "");
      expect(before.join("\n")).not.toMatch(/npm publish|release:publish|gh release/u);
      expect(job.steps[0].with["fetch-depth"]).toBe(0);
    },
  );

  it("runs in the request job before the release tag token is minted", () => {
    const { steps } = workflow("release.yml").jobs.request;
    const gate = steps.findIndex(
      (step) => step.run === "node scripts/check-release-search-quality.mjs",
    );
    expect(gate).toBeLessThan(steps.findIndex((step) => step.id === "tag-token"));
  });

  it("fails the required release PR check when the search check exits non-zero", () => {
    const { steps } = workflow("ci.yml").jobs.ui;
    expect(steps.some((step) => step.run === "node scripts/check-release-pr-evidence.mjs")).toBe(
      true,
    );
    const spawn = vi.fn(() => ({ status: 1 }));
    const log = vi.fn();
    const env = { KEIKO_PR_BASE_SHA: "a".repeat(40) };
    const io = {
      spawn,
      log,
      readBaseApproval: () => readFileSync("portable-runtime-approvals.json", "utf8"),
      readBaseManifest: () => '{"version":"1.0.0"}',
      readHeadManifest: () => '{"version":"1.1.0"}',
      runCheck: () => true,
    };
    expect(runReleasePrEvidence(env, io)).toBe(1);
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      ["scripts/check-release-search-quality.mjs"],
      expect.any(Object),
    );
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("no passing search-quality result or waiver"),
    );
    spawn.mockClear();
    expect(runReleasePrEvidence(env, { ...io, readHeadManifest: io.readBaseManifest })).toBe(0);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("fails the publisher's release-impact preflight when the search check exits non-zero", () => {
    const spawn = vi.fn(() => ({ status: 1 }));
    const log = vi.fn();
    const reportError = vi.fn();
    // A root of its own: the checkout's changelog, catalog and tags must not decide this test.
    const root = mkdtempSync(join(tmpdir(), "keiko-search-preflight-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    for (const file of ["package.json", "release-impact.catalog.json"])
      copyFileSync(new URL(`../../${file}`, import.meta.url), join(root, file));
    const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    writeFileSync(join(root, "CHANGELOG.md"), `## ${version}\n\n### Fixed\n\n- A fix.\n`);
    const io = { root, spawn, log, reportError };
    expect(runReleaseImpactCheck(["--publish"], io)).toBe(1);
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      ["scripts/check-release-search-quality.mjs"],
      expect.any(Object),
    );
    expect(reportError).toHaveBeenCalledWith(
      expect.stringContaining("search quality has not been cleared"),
    );
    expect(log).not.toHaveBeenCalled();
    spawn.mockReturnValue({ status: 0 });
    expect(runReleaseImpactCheck(["--publish"], io)).toBe(0);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("release-impact: PASS"));
  });
});
