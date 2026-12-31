import { existsSync, readFileSync } from "node:fs";
import { URL } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

describe("the boundary workflow", () => {
  const workflow = parse(
    readFileSync(
      new URL("../../.github/workflows/macos-native-boundary.yml", import.meta.url),
      "utf8",
    ),
  );

  it("retires the pull request polling command", () => {
    expect(existsSync(new URL("../wait-for-required-mac-jobs.mjs", import.meta.url))).toBe(false);
  });

  it("keeps every nightly, manual and release measurement independent", () => {
    expect(workflow.on.pull_request).toBeUndefined();
    expect(workflow.on).toHaveProperty("workflow_call");
    expect(workflow.on).toHaveProperty("workflow_dispatch");
    expect(workflow.on.schedule).toHaveLength(1);
    expect(workflow.jobs["required-mac-jobs"]).toBeUndefined();
    const proofs = workflow.jobs["native-boundary"];
    expect(proofs.needs).toBe("nightly-need");
    expect(proofs.if).toBe("${{ !cancelled() && needs.nightly-need.outputs.proven != 'true' }}");
    expect(proofs["runs-on"]).toBe("macos-26");
    expect(
      Object.values(workflow.jobs).some((job) =>
        job.steps.some((step) => step.run?.includes("wait-for-required-mac-jobs")),
      ),
    ).toBe(false);
  });
});
