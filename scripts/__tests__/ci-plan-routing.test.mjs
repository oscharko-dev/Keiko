import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { omissions, planOutputs } from "../resolve-ci-plan.mjs";

const source = readFileSync(".github/workflows/ci.yml", "utf8");
const { jobs } = parse(source);

describe("pull request #5029", () => {
  it("prevents #5028 borrowing during both a full run and an admitted cut", () => {
    const resolver = jobs["verified-tree"].steps.find(({ id }) => id === "correction");
    expect(resolver.if).toContain("needs.change-scope.outputs.ci-plan == ''");
    expect(resolver.if).toContain("vars.KEIKO_CI_FULL_TESTS == 'false'");
    expect(resolver.env.KEIKO_CI_FULL_TESTS).toContain("vars.KEIKO_CI_FULL_TESTS");
  });

  it("uses only the trusted selector and keeps the release gates", () => {
    const owner = jobs["change-scope"];
    const step = owner.steps.find(({ id }) => id === "plan");
    expect(step?.run).toContain("node scripts/resolve-ci-plan.mjs");
    expect(owner.permissions.actions).toBe("read");
    expect(owner.outputs["ci-plan"]).toContain("steps.plan.outputs.ci-plan");
    expect(jobs.ci.needs).toContain("plan-checks");
    expect(JSON.stringify(jobs["plan-checks"])).toContain("check-release-pr-evidence.mjs");
  });

  it("schedules only the measured Windows install and update", async () => {
    const select = async () => ({ cut:true, reason:"reproduced", runtimeChanged:true });
    const {fields}=await planOutputs({}, ".", select);
    expect(fields["runtime-changed"]).toBe("true");
    expect(fields["ci-out"]).toContain(",coverage-packages,");
    expect(fields["ci-out"]).not.toContain(",cross-platform-smoke,");
    expect(fields["ci-out"]).not.toContain(",build-scan-sbom-smoke,");
    expect(fields["ci-out"]).toContain(",ui,");
  });

  it("keeps a full run for any failed lookup", async () => {
    const select = async () => ({ cut:false, reason:"unproven base" });
    const {fields}=await planOutputs({}, ".", select);
    expect(fields["ci-out"]).toBe("");
    expect(fields["ci-plan"]).toBe("");
    expect(omissions("unknown")).toBe(",,");
  });
});

describe("exact planned verdict", () => {
  it("reports all outcomes, including the binding package and the branch checks", () => {
    const gate = jobs.ci.steps.at(-1);
    expect(gate.env.CI_STATES).toContain("toJSON(needs)");
    expect(gate.run).toContain('.value.result == "success"');
    expect(gate.run).toContain('.value.result == "skipped"');
    expect(jobs.ci.needs).toContain("verified-tree");
    expect(jobs.ci.needs).toContain("secret-scan");
  });

  it("requires the full matrix for a misdirected proof or a repository override", async () => {
    const forced = await planOutputs({KEIKO_CI_FULL_TESTS:"true"}, ".");
    expect(forced.fields["ci-plan"]).toBe("");
    expect(jobs["verified-tree"].steps.find(({id})=>id==="correction").if).toContain("vars.KEIKO_CI_FULL_TESTS");
  });
});
