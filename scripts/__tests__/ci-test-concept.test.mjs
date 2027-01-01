import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { expressionScope, interpolate } from "../lib/ci-local/expressions.mjs";
import {
  decisions,
  groupFor,
  jobGroups,
  planFor,
  renderDecisions,
} from "../lib/ci-test-concept.mjs";

function smokeLegs(axes) {
  expect(Object.keys(axes).sort()).toEqual(["leg", "os"]);
  expect(axes.os).toContain("needs.change-scope.outputs.cross-platform-os");
  const source = readFileSync(".github/workflows/ci.yml", "utf8");
  const hosts = JSON.parse(source.match(/cross-platform-os=(\[[^\n]+?\])/u)[1]);
  return hosts.flatMap((os) =>
    axes.leg
      .filter((leg) => !os.startsWith("macos-") || leg === "full")
      .map((leg) => os + "-" + leg),
  );
}

function declaredAxes(key, axes) {
  if (key === "ci/cross-platform-smoke") return smokeLegs(axes);
  expect(Object.keys(axes), key).toHaveLength(1);
  if (key === "e2e-extended/extended-e2e") {
    expect(axes.suite.every((name) => name.startsWith("test:e2e:"))).toBe(true);
    return axes.suite.map((name) => name.slice("test:e2e:".length));
  }
  return Object.values(axes)[0].map(String);
}

function inputTargets(key, runner) {
  if (typeof runner !== "string" || !runner.includes("[inputs.target]")) return [""];
  const options = JSON.parse(runner.split("fromJSON('")[1].split("')")[0]);
  const flow = parse(readFileSync(`.github/workflows/${key.split("/")[0]}.yml`, "utf8"));
  expect(Object.keys(options).sort()).toEqual(
    flow.on.workflow_dispatch.inputs.target.options.sort(),
  );
  return Object.keys(options);
}

function actualLegs(key, job) {
  const shape = job.strategy?.matrix;
  if (!shape) return inputTargets(key, job["runs-on"]);
  const { include, exclude, ...axes } = shape;
  if (key === "ci-simple/coverage") return include.map(({ suite, shard }) => `${suite}-${shard}`);
  if (key === "ci-simple/browsers") {
    const legs = axes.engine.flatMap((engine) => axes.shard.map((shard) => `${engine}-${shard}`));
    return legs.concat(include.map(({ engine, shard }) => `${engine}-${shard}`));
  }
  if (typeof exclude === "string") expect(exclude, key).toContain("needs.");
  else expect(exclude, key).toBeUndefined();
  if (
    key === "portable-assets/stage" ||
    key === "coding-workbench-customer-shape/qualify-npm-runtime"
  ) {
    expect(Object.keys(axes)).toHaveLength(0);
    const github = { event_name: "pull_request", ref: "refs/pull/42/merge" };
    const inputs = { qualify_npm_runtime: false, npm_runtime_candidate: "review" };
    const rows = interpolate(include, expressionScope({ github, inputs }));
    return rows.map((entry) => entry.platform_target ?? entry.target);
  }
  if (Array.isArray(include)) {
    expect(Object.keys(axes)).toHaveLength(0);
    return include.map((entry) => entry.platform_target ?? entry.target);
  }
  if (key === "ci/portable-secure-read") {
    expect(include).toContain("needs.verified-tree.outputs.secure-rows");
    return [...include.matchAll(/"platform_target":"([^"]+)"/gu)].map((match) => match[1]);
  }
  expect(include, key).toBeUndefined();
  return declaredAxes(key, axes);
}

describe("the test contract (#5026)", () => {
  it("owns every job, including jobs outside CI and reusable callers", () => {
    const actual = [];
    for (const file of readdirSync(".github/workflows")) {
      const flow = parse(readFileSync(`.github/workflows/${file}`, "utf8"));
      for (const [key, job] of Object.entries(flow.jobs)) {
        const id = `${file.slice(0, -4)}/${key}`;
        actual.push(id);
        const legs = actualLegs(id, job);
        const owned = jobGroups[id];
        const rows = typeof owned === "string" ? [""] : Object.keys(owned ?? {});
        expect(legs.sort(), id).toEqual(rows.sort());
      }
    }
    expect(Object.keys(jobGroups).sort()).toEqual(actual.sort());
  });

  it("keeps every measured matrix leg in its declared group", () => {
    const inventory = readFileSync("docs/qa/test-concept.md", "utf8");
    const rows = inventory
      .split("### Job ledger")[1]
      .split("\n")
      .filter((line) => line.startsWith("| ") && !line.startsWith("| ---"));
    const covered = new Set();
    for (const line of rows.slice(1)) {
      const [, flow, , , leg, group] = line.split("|").map((cell) => cell.trim());
      const [job, target] = leg.split(" / ");
      const key = `${flow}/${job}`;
      covered.add(leg.includes(" / ") ? `${key}/${target}` : key);
      expect(groupFor(key, target), leg).toBe(group);
    }
    const declared = Object.entries(jobGroups).flatMap(([key, group]) =>
      typeof group === "string" ? [key] : Object.keys(group).map((target) => `${key}/${target}`),
    );
    expect([...covered].sort()).toEqual(declared.sort());
  });

  it.each([
    ["portable-secure-read", "linux-x64", "out"],
    ["portable-secure-read", "macos-x64", "out"],
    ["portable-secure-read", "windows-x64", "out"],
    ["cross-platform-smoke", "windows-latest-full", "out"],
    ["cross-platform-smoke", "windows-latest-install-optional", "out"],
    ["cross-platform-smoke", "windows-latest-install", "run"],
    ["cross-platform-smoke", "windows-future", "run"],
    ["cross-platform-smoke", "macos-future", "run"],
  ])("routes %s on %s for #5029", (job, leg, action) => {
    expect(planFor("Version cut", `ci/${job}`, leg)).toBe(action);
  });

  it("publishes the same decisions that drive selection", () => {
    const concept = readFileSync("docs/qa/test-concept.md", "utf8");
    const table = concept.split("<!-- test-plan:start -->")[1].split("<!-- test-plan:end -->")[0];
    expect(table.trim()).toBe(renderDecisions());
    for (const [kind, row] of Object.entries(decisions)) {
      expect(row, kind).toHaveLength(11);
      expect(row.every((cell) => /^(?:Run|Reuse|Out) .+/u.test(cell))).toBe(true);
    }
  });

  it("runs an undeclared check and a missing row", () => {
    expect(planFor("Version cut", "ci/unknown")).toBe("run");
    expect(planFor("missing", "ci/coverage-ui")).toBe("run");
  });

  it("retains the independent admission contexts on #5029", () => {
    expect(planFor("Version cut", "codeql/Analyze", "actions")).toBe("run");
    expect(planFor("Version cut", "ci/coverage-ui")).toBe("out");
    expect(planFor("Version cut", "ci/build-scan-sbom-smoke")).toBe("run");
  });
});
