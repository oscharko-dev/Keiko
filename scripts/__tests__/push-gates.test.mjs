import { describe, expect, it, vi } from "vitest";

import {
  dataFlowUnchecked,
  designReferenceGate,
  lintHeadroomGate,
  shellRuleGate,
  sonarGate,
} from "../lib/push-gates.mjs";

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

// PR 5055: the local analyzer said 0 while SonarCloud found two shell findings and one taint finding,
// none of which it can measure.

const tree = (files) => ({ cwd: "/checkout", read: (path) => files[path.slice(10)] });
const bash = (...lines) => ["#!/usr/bin/env bash", ...lines, ""].join("\n");
const judge = (files) => shellRuleGate({ ...tree(files), files: Object.keys(files) });

describe("the shell rules SonarCloud applies", () => {
  it.each([
    ["shelldre:S7688", bash('if [ -z "${tag}" ]; then exit 1; fi')],
    ["shelldre:S7688", bash('[ -f "$file" ] || exit 1')],
    ["shelldre:S7679", bash("usage() {", '  echo "$1"', "}")],
    ["shelldre:S7679", bash('say() { printf "%s" "${1}"; }')],
    ["shelldre:S131", bash('case "$mode" in', "  a) run ;;", "esac")],
  ])("reports %s", (rule, script) => {
    const result = judge({ "a.sh": script });
    expect(result).toMatchObject({ code: 1, output: expect.stringContaining(`${rule} a.sh:`) });
  });

  it.each([
    ["a comment that names a here-document", "# form: cat <<EOF"],
    ["a here-string", "grep -q x <<<literal"],
    ["a shift in arithmetic", "x=$((1<<n))"],
    ["text that names a here-document", 'echo "use <<EOF to start"'],
  ])("is not blinded by %s", (_case, line) => {
    const result = judge({ "a.sh": bash(line, "[ -f a ]") });
    expect(result.output).toBe("shelldre:S7688 a.sh:3");
  });

  it.each([
    ["shelldre:S7679", bash("f()", "{", '  echo "$1"', "}")],
    ["shelldre:S7679", bash("function f {", '  echo "$1"', "}")],
    ["shelldre:S7679", bash("f() (", '  echo "$1"', ")")],
    ["shelldre:S7679", bash('die() { echo "error: $1" "see the log for more"; exit 1; }')],
    ["shelldre:S7688", bash("if x; then [ -f a ]; fi")],
    ["shelldre:S7688", bash("while x; do [ -f a ]; done")],
    ["shelldre:S7688", bash("{ [ -f a ]; }")],
  ])("reports %s in an ordinary form", (rule, script) => {
    expect(judge({ "a.sh": script }).output).toContain(rule);
  });

  it("reads quoted text and a marked line as no finding", () => {
    const script = bash(
      "f() {",
      "  awk '{ print $1 }' file",
      '  echo "[ not a test ]"',
      "}",
      'echo "$1"',
      "[ -f a ] || exit 1 # NOSONAR",
    );
    expect(judge({ "a.sh": script })).toMatchObject({ code: 0 });
  });

  it("accepts the forms SonarCloud accepts", () => {
    const script = bash(
      '[[ -n "$tag" ]] || exit 1',
      "usage() {",
      '  local name="$1"',
      '  echo "${name}"',
      "}",
      'case "$mode" in',
      "  a) run ;;",
      "  *) exit 2 ;;",
      "esac",
      "# [ a comment ] $1",
      "cat <<'EOF'",
      "[ not code ]",
      "EOF",
    );
    expect(judge({ "a.sh": script })).toMatchObject({ code: 0 });
  });

  it("asks a plain sh script for no bash test", () => {
    expect(judge({ "a.sh": "#!/bin/sh\n[ -f x ] || exit 1\n" })).toMatchObject({ code: 0 });
  });

  it("has nothing to do without a shell script", () => {
    expect(shellRuleGate({ ...tree({}), files: ["a.ts"] })).toBeUndefined();
  });
});

describe("the taint rules no local run measures", () => {
  it("names a script that hands arguments or environment to files or programs", () => {
    const files = {
      "scripts/a.mjs": 'import { readFileSync } from "node:fs";\nreadFileSync(process.argv[2]);\n',
      "scripts/b.mjs": 'import { join } from "node:path";\njoin(process.env.HOME, "x");\n',
      "scripts/c.mjs": "export const fixed = 1;\n",
      "scripts/__tests__/a.test.mjs": 'import "node:fs";\nprocess.argv;\n',
    };
    const note = dataFlowUnchecked({ ...tree(files), files: Object.keys(files) });
    expect(note).toContain("unchecked");
    expect(note).toContain("scripts/a.mjs");
    expect(note).not.toMatch(/b\.mjs|c\.mjs|a\.test/u);
  });

  it("says nothing when no changed script takes such input", () => {
    expect(dataFlowUnchecked({ ...tree({}), files: ["README.md"] })).toBeUndefined();
  });
});

describe("the design-system reference tests", () => {
  const cwd = "/repo";
  const missing = "browserType.launch: Executable doesn't exist at /x";
  const judgeDesign = (files, result) => {
    const run = vi.fn(() => result);
    const verdict = designReferenceGate({ cwd, paths: files, run, exists: () => true });
    return { run, verdict };
  };

  it("runs them when the design system or the interface changes", () => {
    const inputs = [
      "design-system/jira.css",
      "packages/keiko-ui/src/app/a.module.css",
      "packages/keiko-ui/design-tokens.mjs",
      "packages/keiko-ui/public/avatar.svg",
      "packages/keiko-editor/src/Panel.tsx",
      "packages/keiko-security/src/browser-handoff-page.ts",
    ];
    for (const path of inputs) {
      const { run, verdict } = judgeDesign([path], { status: 0, stdout: "" });
      expect(run).toHaveBeenCalledWith(
        process.execPath,
        ["design-system/run-tests.js", "chromium"],
        expect.objectContaining({ cwd }),
      );
      expect(verdict).toMatchObject({ code: 0 });
    }
  });

  it("is red for a failed reference test", () => {
    const stdout = "✖ failing tests:\n\ntest at a.test.js:1:1\nAssertionError: --chip-cover";
    expect(judgeDesign(["design-system/a.css"], { status: 1, stdout }).verdict).toMatchObject({
      code: 1,
    });
  });

  it("stays red when a missing browser hides only some of the failures", () => {
    const stdout = `✖ failing tests:\n\ntest at a.test.js:1:1\n${missing}\n\ntest at b.test.js:1:1\nAssertionError`;
    expect(judgeDesign(["design-system/a.css"], { status: 1, stdout }).verdict).toMatchObject({
      code: 1,
    });
  });

  it("cannot judge when only the browser is missing", () => {
    const stdout = `✖ failing tests:\n\ntest at a.test.js:1:1\n${missing}`;
    expect(judgeDesign(["design-system/a.css"], { status: 1, stdout }).verdict).toEqual({
      unavailable: expect.stringContaining("npx playwright install chromium"),
    });
  });

  it("has nothing to do for other changes", () => {
    const { run, verdict } = judgeDesign(["packages/keiko-server/src/a.ts"], { status: 0 });
    expect(verdict).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });
});
