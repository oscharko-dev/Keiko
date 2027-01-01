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
  // The release run asks for the audit by dispatch once it published.
  expect(on.workflow_dispatch.inputs.audit_release_run).toBeDefined();
  expect(checkouts.filter(({ ref }) => ref !== undefined).map(({ job }) => job)).toEqual([]);
});

// The whole failing comparison, not its two operands: a job that only printed both would pass those.
const SHELL_CHECK = 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"';
const PWSH_CHECK = [
  "$sha = git rev-parse HEAD",
  "if ($LASTEXITCODE -or $sha -ne $env:GITHUB_SHA) { throw 'Unexpected candidate checkout' }",
].join("\n");

it.each([
  ["qualify", (run) => run === SHELL_CHECK],
  ["repository-relay", (run) => run === SHELL_CHECK],
  ["qualify-npm-runtime", (run) => run.startsWith(`${PWSH_CHECK}\n`)],
])("%s fails unless it checked out the commit of its run", (name, compares) => {
  // The first step that reads the checkout, and nothing that lets the job go on when it fails.
  const { steps, "continue-on-error": tolerated } = jobs[name];
  const check = steps.find((step) => step.run?.includes("git rev-parse HEAD"));
  expect(compares(check.run)).toBe(true);
  expect([tolerated, check.if, check["continue-on-error"]]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});
