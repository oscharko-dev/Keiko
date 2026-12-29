// The post-publication audit made `workflow_run` a trigger of this workflow. SonarCloud then read
// every checkout with a `ref` expression as a way to check out the triggering run's head
// (githubactions:S7631), and its rules for workflows cannot be run on a developer's machine. The
// default checkout takes the same commit, so no job here names a revision.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { expect, it } from "vitest";
import { parse } from "yaml";

const { on, jobs } = parse(
  readFileSync(
    resolve(import.meta.dirname, "../../.github/workflows/coding-workbench-customer-shape.yml"),
    "utf8",
  ),
);

const checkouts = Object.entries(jobs).flatMap(([job, { steps = [] }]) =>
  steps
    .filter((step) => step.uses?.startsWith("actions/checkout@"))
    .map((step) => ({ job, ref: step.with?.ref, steps })),
);

it("checks out no named revision where a finished release can start it", () => {
  expect(on.workflow_run).toBeDefined();
  expect(checkouts.filter(({ ref }) => ref !== undefined).map(({ job }) => job)).toEqual([]);
});

// Before and after: these jobs compare what was checked out with the commit of their own run.
it.each(["qualify", "repository-relay", "qualify-npm-runtime"])(
  "%s proves that it measures the commit of its run",
  (name) => {
    const script = jobs[name].steps.map((step) => step.run ?? "").join("\n");
    expect(script).toMatch(/git rev-parse HEAD/u);
    expect(script).toContain("GITHUB_SHA");
  },
);
