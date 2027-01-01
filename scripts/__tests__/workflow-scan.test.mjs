import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { workflowScan, workflowScanPins } from "../lib/workflow-scan.mjs";

const HYGIENE = readFileSync(
  resolve(import.meta.dirname, "..", "..", ".github", "workflows", "workflow-hygiene.yml"),
  "utf8",
);
const FILES = [HYGIENE];

function programs(...found) {
  return (name) => {
    if (!found.includes(name)) throw new Error(`${name} not found`);
    return `/tools/${name}`;
  };
}

const finished = (status, stdout = "") => ({ status, stdout, stderr: "" });

describe("the pull request's workflow scan", () => {
  it("reads the version and configuration the workflow pins", () => {
    expect(workflowScanPins(FILES)).toEqual({ version: "1.26.1", config: ".github/zizmor.yml" });
  });

  it("is absent when no workflow runs zizmor", () => {
    expect(workflowScan({ workflows: ["jobs: {}"], cwd: "/repo" })).toBeUndefined();
  });

  it("refuses a step that pins no version", () => {
    const loose = "jobs:\n  a:\n    steps:\n      - uses: zizmorcore/zizmor-action@abc\n";
    expect(workflowScan({ workflows: [loose], cwd: "/repo" })).toMatchObject({ code: 1 });
  });

  it("runs the pinned version with the repository's configuration, offline", () => {
    const run = vi.fn(() => finished(0, "No findings"));
    const result = workflowScan({ workflows: FILES, cwd: "/repo", run, find: programs("uvx") });
    expect(result).toMatchObject({ code: 0 });
    expect(run).toHaveBeenCalledWith(
      "/tools/uvx",
      ["zizmor@1.26.1", "--config", ".github/zizmor.yml", "--offline", "--no-progress", "."],
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  it("is red on a finding", () => {
    const run = () => finished(14, "error[dangerous-triggers]");
    const result = workflowScan({ workflows: FILES, cwd: "/repo", run, find: programs("uvx") });
    expect(result).toMatchObject({ code: 1, output: "error[dangerous-triggers]" });
  });

  it("uses an installed zizmor only of the pinned version", () => {
    const at = (version) => (_program, args) =>
      args[0] === "--version" ? finished(0, `zizmor ${version}\n`) : finished(0);
    const find = programs("zizmor");
    expect(workflowScan({ workflows: FILES, cwd: "/r", run: at("1.26.1"), find })).toMatchObject({
      code: 0,
    });
    const other = workflowScan({ workflows: FILES, cwd: "/r", run: at("1.0.0"), find });
    expect(other.unavailable).toContain("zizmor 1.26.1");
  });

  it("says that it could not run when neither program is there", () => {
    const result = workflowScan({ workflows: FILES, cwd: "/r", find: programs() });
    expect(result.unavailable).toContain("uvx");
    expect(result.code).toBeUndefined();
  });
});
