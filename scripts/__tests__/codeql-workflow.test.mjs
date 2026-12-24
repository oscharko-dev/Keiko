import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const workflow = parse(
  readFileSync(join(import.meta.dirname, "../../.github/workflows/codeql.yml"), "utf8"),
);

describe("CodeQL workflow", () => {
  // #4931: with incremental analysis on, the `dev` run built an 8.8 GB base it could not upload
  // and ran past its time limit. CODEQL_OVERLAY_DATABASE_MODE overrides the action's own choice.
  it("keeps overlay analysis off for every analysed language", () => {
    expect(workflow.jobs.Analyze.env.CODEQL_OVERLAY_DATABASE_MODE).toBe("none");
    const overridden = workflow.jobs.Analyze.steps.filter(
      (step) => step.env?.CODEQL_OVERLAY_DATABASE_MODE !== undefined,
    );
    expect(overridden).toEqual([]);
  });
});
