import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  coverageGate,
  coverageNotMeasured,
  dropCoverageReports,
  scriptCoverageRuns,
} from "../lib/push-coverage.mjs";

const UI = "packages/keiko-ui/coverage/lcov.info";
const PAGE = "packages/keiko-ui/src/app/page.ts";
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repository() {
  const root = mkdtempSync(join(tmpdir(), "keiko-push-coverage-"));
  roots.push(root);
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@invalid", "-c", "commit.gpgsign=false", ...args],
      { cwd: root, encoding: "utf8", windowsHide: true },
    ).trim();
  const write = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git("init", "-q", "-b", "base");
  write("README.md", "x\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("switch", "-qc", "head");
  write(PAGE, "one\ntwo\n");
  git("add", "-A");
  git("commit", "-qm", "page");
  return { root, git, write };
}

describe("coverageGate", () => {
  it.each([
    [1, "DA:1,1\nDA:2,1", "100.0%"],
    [1, "DA:1,1\nDA:2,0", "50.0%"],
  ])("judges the interface's report, which names files from its own folder", (_, data, ratio) => {
    const { root, git, write } = repository();
    write(UI, `SF:src/app/page.ts\n${data}\nend_of_record\n`);
    const result = coverageGate({ cwd: root, base: "base", git });
    expect(result.output).toContain(ratio);
    expect(result.code).toBe(ratio === "100.0%" ? 0 : 1);
  });

  it("is red without any report, and when Git cannot answer", () => {
    const { root, git } = repository();
    expect(coverageGate({ cwd: root, base: "base", git }).code).toBe(1);
    const silent = () => undefined;
    const { write } = repository();
    write(UI, "");
    expect(() => coverageGate({ cwd: root, base: "base", git: silent })).not.toThrow();
  });
});

describe("the reports and the script runs", () => {
  it("drops the reports of an earlier run", () => {
    const { root, write } = repository();
    write(UI, "SF:src/app/page.ts\n");
    dropCoverageReports(root);
    expect(existsSync(join(root, UI))).toBe(false);
  });

  it("measures changed scripts with the whole scripts suite, and nothing else", () => {
    expect(scriptCoverageRuns(["README.md", "scripts/__tests__/a.test.mjs", PAGE])).toEqual([]);
    const [run] = scriptCoverageRuns(["scripts/lib/a.mjs", PAGE]);
    expect(run.command).toContain("run --config vitest.coverage.scripts.config.ts");
    expect(run.command).toContain("--coverage.reporter=lcovonly");
  });

  it("names new code that no run measures, and stays quiet without any", () => {
    expect(coverageNotMeasured(["README.md"])).toBeUndefined();
    expect(coverageNotMeasured([PAGE])).toContain("not measured");
  });
});
