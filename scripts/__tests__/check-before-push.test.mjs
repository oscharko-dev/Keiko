import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LEFT_OUT, plan, PREPARATION, runAll, workflowChecks } from "../check-before-push.mjs";

const WORKFLOWS = resolve(import.meta.dirname, "..", "..", ".github", "workflows");
const FILES = readdirSync(WORKFLOWS).map((name) => readFileSync(join(WORKFLOWS, name), "utf8"));

function workflow(run, { on = "pull_request", runsOn = "ubuntu-latest" } = {}) {
  return JSON.stringify({ on: { [on]: {} }, jobs: { a: { "runs-on": runsOn, steps: [{ run }] } } });
}

describe("the checks read from the workflows", () => {
  it("finds a check inside a longer script, once, and nothing else", () => {
    const script =
      'if npm run check:a -- --base "$BASE"; then\n  npm run check:b\nfi\nnpm run lint';
    expect(workflowChecks([workflow(script), workflow("npm run check:b")])).toEqual([
      "npm run check:a -- --base $BASE",
      "npm run check:b",
    ]);
  });

  it("reads only Linux jobs of pull-request workflows", () => {
    expect(workflowChecks([workflow("npm run check:a", { on: "schedule" })])).toEqual([]);
    expect(workflowChecks([workflow("npm run check:a", { runsOn: "windows-2025" })])).toEqual([]);
  });

  it("covers the evidence only a fresh UI build can judge, after that build", () => {
    const { run } = plan(workflowChecks(FILES), true);
    expect(run).toContain("npm run check:editor-release-evidence");
    expect(plan(workflowChecks(FILES), false).run).toContain(
      "node scripts/check-editor-evidence-origin.mjs",
    );
    expect(run).toContain("npm run check:update-ui-evidence");
    expect(PREPARATION.indexOf("npm run build:ui")).toBeGreaterThan(0);
    expect(run.filter((command) => PREPARATION.includes(command))).toEqual([]);
  });

  it("holds no exception that matches no check any more", () => {
    const { leftOut } = plan(workflowChecks(FILES));
    const unused = LEFT_OUT.filter(
      ({ command }) => !leftOut.some((entry) => command.test(entry.command)),
    );
    expect(unused).toEqual([]);
  });
});

describe("running the checks", () => {
  let root;
  let printed;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "check-before-push-"));
    printed = [];
    vi.spyOn(console, "log").mockImplementation((line) => printed.push(line));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function script(name, body) {
    const path = join(root, name);
    writeFileSync(path, body);
    return `node ${path}`;
  }

  it("runs every check although one fails, and prints the end of the failed one", async () => {
    const bad = script("bad.mjs", 'console.error("stale evidence"); process.exit(1);');
    const good = script("good.mjs", 'console.log("fine");');
    expect(await runAll([bad, good], {}, 2)).toEqual([bad]);
    expect(printed.join("\n")).toContain("stale evidence");
    expect(printed.join("\n")).not.toContain("fine");
  });

  it("passes the workflow's variables and fails on one it does not know", async () => {
    const check = script("arg.mjs", 'process.exit(process.argv[2] === "abc" ? 0 : 1);');
    expect(await runAll([`${check} $BASE`], { BASE: "abc" }, 1)).toEqual([]);
    expect(await runAll([`${check} $OTHER`], { BASE: "abc" }, 1)).toHaveLength(1);
  });
});
