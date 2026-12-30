import { describe, expect, it, vi } from "vitest";

import { lintHeadroomGate, sonarGate } from "../lib/push-gates.mjs";

// PR 5049 went red twice on what the quick check before a push could have said: a SonarCloud finding
// on an old line of a changed file, and a lint partition at its memory budget.

const found = () => "/usr/bin/docker";
const exit = (status, stdout = "") => ({ status, stdout, stderr: "" });
const base = { cwd: "/checkout", base: "abc123", platform: "linux", find: found };
const present = () => true;

function runner(results) {
  return vi.fn(() => results.shift());
}

describe("the analyzer before a push", () => {
  it("judges every changed file as a whole, so an old finding is red as well", () => {
    const run = runner([exit(0), exit(1, "css:S4666 design-system/workbench-frame.css")]);

    const result = sonarGate({ ...base, run, exists: present, files: ["a.css"] });

    expect(result).toMatchObject({ code: 1, output: expect.stringContaining("css:S4666") });
    const [, args] = run.mock.calls[1];
    expect(args).toEqual(["docker/gates/run-sonar.sh", "--base", "abc123"]);
    expect(args).not.toContain("--new-lines");
  });

  it("is green only when the analyzer says so", () => {
    const run = runner([exit(0), exit(0)]);
    expect(sonarGate({ ...base, run, exists: present, files: ["a.ts"] })).toMatchObject({
      code: 0,
    });
  });

  it.each([
    ["no container runtime answers", { run: runner([exit(1)]) }, "Docker"],
    ["the analyzer could not start", { run: runner([exit(0), exit(2, "not built")]) }, "not built"],
    ["on Windows", { run: runner([]), platform: "win32" }, "Windows"],
  ])("says that nothing was judged when %s", (_case, overrides, reason) => {
    const result = sonarGate({ ...base, exists: present, files: ["a.ts"], ...overrides });
    expect(result.unavailable).toContain(reason);
    expect(result.code).toBeUndefined();
  });

  it("has nothing to do without the analyzer in the checkout or without changed files", () => {
    const run = runner([]);
    expect(sonarGate({ ...base, run, exists: () => false, files: ["a.ts"] })).toBeUndefined();
    expect(sonarGate({ ...base, run, exists: present, files: [] })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });
});

describe("the lint budget before a push", () => {
  const big = { ...base, exists: present, memory: () => 32 * 1024 ** 3 };

  it("lints the parts the change grows, with room to spare demanded", () => {
    const run = runner([exit(1, "repository root: peaked above 95 %")]);

    const result = lintHeadroomGate({ ...big, run, files: ["scripts/a.mjs", "README.md"] });

    expect(result).toMatchObject({ code: 1 });
    const [, args, options] = run.mock.calls[0];
    expect(args).toEqual(["scripts/lint-repository.mjs"]);
    expect(options.env).toMatchObject({
      KEIKO_LINT_FILES: "scripts/a.mjs",
      KEIKO_LINT_BUDGET_PERCENT: "95",
    });
  });

  it("does not lint a change without code", () => {
    const run = runner([]);
    expect(lintHeadroomGate({ ...big, run, files: ["README.md"] })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

  it("says that nothing was judged on a machine too small for the largest part", () => {
    const run = runner([]);
    const result = lintHeadroomGate({
      ...big,
      run,
      memory: () => 8 * 1024 ** 3,
      files: ["scripts/a.mjs"],
    });
    expect(result.unavailable).toContain("GiB");
    expect(run).not.toHaveBeenCalled();
  });
});
