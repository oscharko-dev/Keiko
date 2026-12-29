import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { releaseTiming } from "../report-release-timing.mjs";

const SHA = "9ae60f8885abd8d4442faa538caa60768dff475a";
const REPOSITORY = "oscharko-dev/Keiko";
const env = {
  GITHUB_REF_NAME: "v1.7.2",
  GITHUB_REPOSITORY: REPOSITORY,
  GITHUB_RUN_ID: "50815635362",
  GITHUB_SHA: SHA,
  KEIKO_NPM_BUILD_RUN_ID: "50807082260",
};

// The recorded times of the 1.7.2 release.
function answers() {
  return {
    [`repos/${REPOSITORY}/commits/${SHA}`]: {
      commit: {
        committer: { date: "2026-12-21T13:03:56Z" },
        author: { date: "2026-12-20T00:00:00Z" },
      },
    },
    [`repos/${REPOSITORY}/actions/runs/50807082260`]: {
      created_at: "2026-12-21T13:05:44Z",
      updated_at: "2026-12-21T13:38:48Z",
    },
    [`repos/${REPOSITORY}/actions/runs/50815635362`]: {
      created_at: "2026-12-21T13:53:03Z",
      run_started_at: "2026-12-21T13:53:03Z",
    },
  };
}

const spec = { name: "@oscharko-dev/keiko", version: "1.7.2" };

function npm(publishedAt = "2026-12-21T13:55:00.000Z") {
  return () => ({
    status: 0,
    stdout: JSON.stringify({ "1.7.1": "2026-12-22T00:00:00.000Z", "1.7.2": publishedAt }),
  });
}

function gh(table) {
  return (args) => {
    const path = args.find((arg) => arg.startsWith("repos/"));
    return table[path] === undefined
      ? { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" }
      : { status: 0, stdout: JSON.stringify(table[path]), stderr: "" };
  };
}

describe("report-release-timing", () => {
  // The end is npm's own publish time, not the later end of the job.
  it("names the minutes from merge to npm and of every phase", () => {
    const runNpm = vi.fn(npm());
    expect(releaseTiming({ env, runGh: gh(answers()), runNpm, spec }).line).toBe(
      "Release timing of v1.7.2: 51 min from merge to npm (merge to tag build 2, tag build 33, " +
        "tag build to publish 14, publish run to npm 2).",
    );
    // Without `--prefer-online` npm may answer from a cache that does not know the version yet.
    expect(runNpm.mock.calls).toEqual([
      [["view", "@oscharko-dev/keiko", "time", "--json", "--prefer-online"]],
    ]);
  });

  it.each([
    ["a missing build id", { KEIKO_NPM_BUILD_RUN_ID: "" }, /stable tag build is missing/u],
    ["a malformed commit", { GITHUB_SHA: "dev" }, /release commit is missing or malformed/u],
  ])("reports no number for %s", (_label, change, message) => {
    expect(() =>
      releaseTiming({
        env: { ...env, ...change },
        runGh: gh(answers()),
        runNpm: npm(),
        spec,
      }),
    ).toThrow(message);
  });

  it("reports no number for a run without times or a failed read", () => {
    const table = answers();
    table[`repos/${REPOSITORY}/actions/runs/50807082260`] = {};
    expect(() => releaseTiming({ env, runGh: gh(table), runNpm: npm(), spec })).toThrow(
      /no usable start and end/u,
    );
    table[`repos/${REPOSITORY}/actions/runs/50807082260`] = undefined;
    expect(() => releaseTiming({ env, runGh: gh(table), runNpm: npm(), spec })).toThrow(
      /stable tag build/u,
    );
  });

  // An owner may dispatch the publish again after a failure; it then skips what npm already holds.
  it.each([
    [
      "published by an earlier run",
      npm("2026-12-21T13:50:00.000Z"),
      /not published by this attempt/u,
    ],
    ["npm cannot date", npm(null), /not published by this attempt/u],
    ["of a failed lookup", () => ({ status: 1, stdout: "" }), /did not say when/u],
  ])("reports no number for a version %s", (_label, runNpm, message) => {
    expect(() => releaseTiming({ env, runGh: gh(answers()), runNpm, spec })).toThrow(message);
  });

  // The advance repeats a first attempt that got no runner; the attempt that publishes reports.
  it("reports a later attempt only when that attempt published the version", () => {
    const table = answers();
    table[`repos/${REPOSITORY}/actions/runs/50815635362`].run_started_at = "2026-12-21T14:20:00Z";
    const report = (publishedAt) =>
      releaseTiming({ env, runGh: gh(table), runNpm: npm(publishedAt), spec });
    expect(report("2026-12-21T14:25:00Z").line).toContain("81 min");
    expect(() => report("2026-12-21T13:55:00Z")).toThrow(/not published by this attempt/u);
  });

  it("runs before waiting for portable builders, after npm serves the version, and cannot fail the release", () => {
    const workflow = parse(
      readFileSync(
        new globalThis.URL("../../.github/workflows/release.yml", import.meta.url),
        "utf8",
      ),
    );
    const job = Object.values(workflow.jobs).find((entry) => entry.name === "Publish to npm");
    const report = job.steps.findIndex(
      (step) => step.run === "node scripts/report-release-timing.mjs",
    );
    expect(report).toBeGreaterThan(job.steps.findIndex((step) => step.id === "registry"));
    expect(report).toBeLessThan(job.steps.findIndex((step) => step.run?.includes("gh run watch")));
    expect(job.steps[report]).toMatchObject({
      "continue-on-error": true,
      run: "node scripts/report-release-timing.mjs",
      "timeout-minutes": 2,
    });
    // Reads only, with the job's token; the build id is the job-level one authorize named.
    expect(job.steps[report].env).toEqual({ GITHUB_TOKEN: "${{ github.token }}" });
    expect(job.env.KEIKO_NPM_BUILD_RUN_ID).toBe("${{ needs.authorize.outputs.run-id }}");
  });
});
