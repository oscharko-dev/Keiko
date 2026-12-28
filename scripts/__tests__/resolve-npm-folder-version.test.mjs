import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";

import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { resolveNpmFolderVersion } from "../resolve-npm-folder-version.mjs";
import {
  npmFolderPrVersionResolver,
  rejectBlindNpmFolderPrResolver,
} from "../testing/release-lab/publication/release-tree.mjs";

const rootPackage = { name: "@oscharko-dev/keiko", version: "1.7.2" };
const npmFound = { status: 0, stdout: '"1.7.2"\n', stderr: "" };
const npmMissing = { status: 1, stdout: "", stderr: "npm error code E404\n" };
const npmDown = { status: 1, stdout: "", stderr: "npm error code ECONNRESET\n" };
const releaseFound = { status: 0, stdout: '{"tag_name":"v1.7.2"}', stderr: "" };
const releaseMissing = {
  status: 1,
  stdout: '{"message":"Not Found"}',
  stderr: "gh: Not Found (HTTP 404)",
};
const releaseDown = { status: 1, stdout: "", stderr: "gh: Server Error (HTTP 502)" };

function run({ env = {}, gh = releaseFound, npm = npmFound } = {}) {
  const runGh = vi.fn(() => gh);
  const runNpm = vi.fn(() => npm);
  const report = () =>
    resolveNpmFolderVersion({
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "owner/repo", ...env },
      rootPackage,
      runGh,
      runNpm,
    });
  return { report, runGh, runNpm };
}

function qualificationWorkflow() {
  return parse(
    readFileSync(
      new URL("../../.github/workflows/npm-folder-qualify.yml", import.meta.url),
      "utf8",
    ),
  );
}

describe("npm folder qualification version (#4931)", () => {
  it("runs for a version that npm and the product releases hold", () => {
    const { report, runGh, runNpm } = run();
    expect(report().outputs).toBe("version=1.7.2\npublishable=true\n");
    expect(runNpm.mock.calls[0][0]).toContain("@oscharko-dev/keiko@1.7.2");
    // A mirror configured on the machine must not answer for the public registry.
    expect(runNpm.mock.calls[0][0].at(-1)).toBe("--registry=https://registry.npmjs.org/");
    expect(runGh.mock.calls[0][0].join(" ")).toContain("repos/owner/repo/releases/tags/v1.7.2");
  });

  it.each([
    ["npm confirms the version is absent", { npm: npmMissing }, "npm does not hold"],
    ["GitHub confirms the release is absent", { gh: releaseMissing }, "v1.7.2 does not exist"],
  ])("skips a pull request only when %s", (_name, answers, reason) => {
    const report = run(answers).report();
    expect(report.outputs).toBe("version=1.7.2\npublishable=false\n");
    expect(report.line).toContain(reason);
  });

  it.each([
    ["npm lookup", { npm: npmDown }],
    ["GitHub lookup", { gh: releaseDown }],
  ])("fails a pull request when the %s fails for another reason", (_name, answers) => {
    expect(run(answers).report).toThrow(/could not/u);
  });

  it.each(["schedule", "workflow_dispatch", "release"])(
    "requires a published version for %s",
    (event) => {
      const env = { GITHUB_EVENT_NAME: event };
      expect(run({ env, npm: npmMissing }).report).toThrow("published version");
      expect(run({ env, gh: releaseMissing }).report).toThrow("published version");
    },
  );

  it("prefers the requested version and refuses anything but x.y.z", () => {
    const requested = run({
      env: { REQUESTED_VERSION: "1.7.1" },
      npm: { ...npmFound, stdout: '"1.7.1"' },
    });
    expect(requested.report().outputs).toContain("version=1.7.1\n");
    for (const version of ["1.7", "1.7.1-beta.1", "1.7.1\npublishable=true", "v1.7.1"]) {
      const refused = run({ env: { REQUESTED_VERSION: version } });
      expect(refused.report, version).toThrow("version must be x.y.z");
      expect(refused.runNpm).not.toHaveBeenCalled();
    }
  });

  it("checks nightly and manual trigger mutations using the actual workflow", async () => {
    const { on, jobs } = qualificationWorkflow();
    const step = jobs.resolve.steps.find(({ id }) => id === "resolve");
    const refusal = (answers) => {
      const { outputs } = run(answers).report();
      return { status: 0, skipped: true, outputs: outputs.trim().split("\n") };
    };
    // Rejects when any of the mutations is accepted.
    await expect(
      rejectBlindNpmFolderPrResolver(
        {
          missingNpm: refusal({ npm: npmMissing }),
          missingRelease: refusal({ gh: releaseMissing }),
        },
        { on, step, resolve: jobs.resolve },
      ),
    ).resolves.toBeUndefined();
  });

  // The release lab additionally executes the exact Ubuntu workflow step with
  // /bin/bash and POSIX command links. The policy controls above run on every OS.
  it.runIf(process.platform !== "win32")(
    "executes the resolver through the POSIX lab",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "nightly-folder-"));
      try {
        const probe = await npmFolderPrVersionResolver({ root });
        expect(probe).toMatchObject({
          status: "passed",
          negativeControl: "passed",
          resolver: { boundary: "npm-and-gh-command-stand-ins" },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("is the workflow's only decision about whether the native legs run", () => {
    const workflow = qualificationWorkflow();
    const step = workflow.jobs.resolve.steps.find(({ id }) => id === "resolve");
    expect(step.run).toBe("node scripts/resolve-npm-folder-version.mjs");
    expect(step.env.GITHUB_TOKEN).toBe("${{ github.token }}");
    expect(workflow.on.pull_request).toBeUndefined();
    expect(workflow.on.schedule).toHaveLength(1);
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(workflow.on).toHaveProperty("workflow_call");
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (name === "resolve") continue;
      expect(job.if, name).toBe("needs.resolve.outputs.publishable == 'true'");
    }
  });
});
