import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
// ADR-0159 moved zizmor out of its own ci.yml job and into a step of the bundled `workflow hygiene`
// job. Every assertion below is the one it made about the job, re-anchored on the step.
const workflow = readFileSync(resolve(repoRoot, ".github/workflows/workflow-hygiene.yml"), "utf8");
const config = readFileSync(resolve(repoRoot, ".github/zizmor.yml"), "utf8");

const ZIZMOR_ACTION_SHA = "1b4550e929643b8b26a62303c6bd64814271a4f1";

// The job these assertions moved from contained zizmor and nothing else; the one they moved to runs
// four tools. Scoping to the step keeps the pin as tight as it was: another step carrying
// `annotations: true` must not be able to satisfy an assertion about zizmor's invocation.
function zizmorStep(source) {
  return /( {6}- name: Run zizmor\n(?: {8}.*\n| {10}.*\n)*)/u.exec(source)?.[1] ?? "";
}

describe("zizmor workflow job", () => {
  it("uses the verified zizmor-action release commit and a pinned zizmor version", () => {
    expect(workflow).toContain(`zizmorcore/zizmor-action@${ZIZMOR_ACTION_SHA}`);
    // Anchored on the step that invokes it, not on a job key: ADR-0159 replaced the `zizmor:` job
    // with a `Run zizmor` step, and the version must stay pinned to that specific invocation rather
    // than to any `version:` that happens to appear later in the file.
    expect(workflow).toMatch(/- name: Run zizmor\n[\s\S]*?version:\s*"1\.26\.1"/u);
  });

  it("fails the job on findings instead of only reporting via SARIF", () => {
    // advanced-security uses zizmor's --format=sarif under the hood, which never returns a
    // non-zero exit code (SARIF consumers read the report, not the process exit code) - so the
    // job would stay green even with findings. annotations: true keeps the job's own exit code
    // as the gate, matching every other check in this repository.
    const step = zizmorStep(workflow);
    expect(step, "the Run zizmor step must exist").not.toBe("");
    expect(step).toMatch(/advanced-security:\s*false/u);
    expect(step).toMatch(/annotations:\s*true/u);
  });

  it("uses read-only repository permissions and disables checkout credentials", () => {
    const jobBlock = workflow.match(/ {2}workflow-hygiene:\n(?:.*\n)*?(?= {2}\S|$)/u)?.[0] ?? "";
    expect(jobBlock).toMatch(/ {4}permissions:\n/u);
    expect(jobBlock).not.toMatch(/^ {6}[\w-]+: write$/mu);
    expect(jobBlock).toContain("persist-credentials: false");
  });

  // The ignore accepted caches that ci.yml saved. It saves none now, so the acceptance stays gone: a
  // new saving step needs its own documented justification, and an attesting job restores no cache.
  it("keeps no cache-poisoning ignore while ci.yml saves no cache", () => {
    expect(config).not.toMatch(/cache-poisoning:/u);
    const ci = parse(readFileSync(resolve(repoRoot, ".github/workflows/ci.yml"), "utf8"));
    for (const [id, job] of Object.entries(ci.jobs)) {
      const uses = job.steps.map((step) => String(step.uses ?? ""));
      expect(
        uses.filter((action) => action.startsWith("actions/cache@")),
        id,
      ).toEqual([]);
      if (job.permissions?.attestations === "write") {
        expect(
          uses.filter((action) => action.startsWith("actions/cache")),
          id,
        ).toEqual([]);
      }
    }
  });

  it("carries no misfeature ignore since the MSVC GITHUB_ENV steps were removed", () => {
    // The only misfeature exception covered the workflow steps that persisted the MSVC
    // environment via GITHUB_ENV. Those steps are gone (the staging script owns MSVC
    // resolution, #3075), so the ignore block must stay gone with them — a new misfeature
    // exception requires its own documented justification, not a revival of this one.
    expect(config).not.toMatch(/misfeature:/u);
  });

  it("keeps no adhoc-packages ignore once the publish jobs stopped reinstalling npm", () => {
    // The ignore accepted `npm install --global npm@<pin>` in the two jobs that publish with OIDC
    // authority. That step ran registry-served bytes with the job's publishing and signing
    // authority and is gone (ADR-0130 D2), so the acceptance must stay gone with it: a new ad-hoc
    // global install needs its own documented justification, not a revival of this one.
    expect(config).not.toMatch(/adhoc-packages:/u);
  });

  it("keeps no accepted trigger finding for a workflow without that trigger", () => {
    // The qualification lost its `workflow_run` trigger; a returning one must be judged anew.
    expect(config).not.toContain("- coding-workbench-customer-shape.yml:");
  });
});
