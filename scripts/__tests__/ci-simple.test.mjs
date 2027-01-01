import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const workflow = parse(readFileSync(".github/workflows/ci-simple.yml", "utf8"));
const { jobs } = workflow;
const commands = (job) => job.steps.map((step) => step.run).join("\n");

describe("fresh comparison checks", () => {
  it("keeps all work parallel except for merging reports, push provenance and the verdict", () => {
    expect(Object.keys(jobs)).toHaveLength(16);
    expect(Object.keys(jobs).filter((key) => jobs[key].needs)).toEqual([
      "coverage-sonar",
      "sbom-provenance",
      "ci",
    ]);
    expect(jobs.ci.needs.toSorted()).toEqual(
      Object.keys(jobs)
        .filter((key) => key !== "ci")
        .sort(),
    );
    expect(jobs["coverage-sonar"].needs).toBe("coverage");
    expect(jobs["sbom-provenance"].needs).toEqual(["secret-scan", "build-scan-sbom-smoke", "ui"]);
  });

  it("keeps the document and release checks when every test runs", () => {
    expect(commands(jobs.quality)).toContain("npm run check:editor-doc-links");
    expect(commands(jobs.quality)).toContain("npm run check:release-required-workflows");
    expect(commands(jobs.coverage)).toContain("npm run provision:ripgrep");
    expect(commands(jobs.ui)).toContain("node scripts/check-release-pr-evidence.mjs");
    expect(commands(jobs["secret-scan"])).toContain("node scripts/check-hotfix-lane.mjs");
  });

  it("requires the exact shard set for each suite before judging coverage", () => {
    const rows = jobs.coverage.strategy.matrix.include;
    for (const [suite, count] of Object.entries({ packages: 14, scripts: 3, ui: 2 })) {
      const expected = Array.from({ length: count }, (_, index) => index + 1);
      expect(
        rows
          .filter((row) => row.suite === suite)
          .map((row) => row.shard)
          .sort((a, b) => a - b),
      ).toEqual(expected);
      expect(commands(jobs.coverage)).toContain("--shard=${{ matrix.shard }}/" + String(count));
      expect(commands(jobs["coverage-sonar"])).toContain(
        `require_shards ${suite} ${String(count)}`,
      );
    }
  });

  it("keeps all inventory uploads and merges scoped to this run", () => {
    const upload = jobs.coverage.steps.find((step) =>
      step.with?.name?.startsWith("coverage-blob-"),
    );
    expect(upload.with["include-hidden-files"]).toBe(true);
    expect(upload.with["if-no-files-found"]).toBe("error");
    expect(commands(jobs["coverage-sonar"])).toContain("--mergeReports=.vitest-reports-ui");
    expect(JSON.stringify(jobs.coverage)).not.toContain("restore-mac-coverage");
  });

  it("takes the hosted Mac measurements nightly and off dev, and requires them there", () => {
    for (const key of ["mac-hosted-secure-read", "mac-hosted-smoke"]) {
      expect(jobs[key].if).toContain("github.event_name == 'schedule'");
      expect(jobs[key].if).toContain("github.base_ref != 'dev'");
      expect(jobs.ci.needs).toContain(key);
    }
    expect(jobs["mac-hosted-secure-read"].strategy.matrix.include).toContain("macos-15-intel");
    expect(commands(jobs["mac-hosted-smoke"])).toContain("npm run check:native:macos");
    expect(commands(jobs["mac-hosted-smoke"])).toContain("npm run smoke:install:optional");
    expect(jobs.ci.steps[0].env.HOSTED_MAC).toContain(jobs["mac-hosted-smoke"].if);
  });
});
