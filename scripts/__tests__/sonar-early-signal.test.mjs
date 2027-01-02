import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

// #4931: the early Sonar signal. Its step turns the analyzer's answer into the result of its
// step in the `advice` leg of the `quality` job, which must never decide the workflow run.
const workflow = parse(
  readFileSync(join(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8"),
);
const job = workflow.jobs.quality;
const step = job.steps.find((entry) => entry.name === "Report Sonar findings on new lines");
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Runs the step against a runner script that prints `output` and exits with `status`. */
function runStep(output, status) {
  const root = mkdtempSync(join(tmpdir(), "keiko-sonar-early-"));
  roots.push(root);
  mkdirSync(join(root, "docker", "gates"), { recursive: true });
  const stubs = {
    "docker/gates/run-sonar.sh": `printf '%s\\n' '${output}'\nexit ${String(status)}`,
    sudo: "exit 0",
    git: "echo base",
    // A stand-in, since stock macOS has none; it keeps the limit it was given.
    timeout: 'printf "%s" "$1" > limit\nshift\nexec "$@"',
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(root, name), 0o755);
  }
  const result = spawnSync("bash", ["-e", "-c", step.run], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: `${root}:${process.env.PATH ?? ""}`, RUNNER_TEMP: root, BASE_SHA: "base" },
  });
  const limit = existsSync(join(root, "limit")) ? readFileSync(join(root, "limit"), "utf8") : "";
  return { ...result, limit };
}

describe.skipIf(process.platform === "win32")("the early Sonar signal", () => {
  it("is red on a finding and green on a clean verdict", () => {
    expect(runStep("local-sonar: 2 finding(s) SonarCloud would likely report.", 1).status).toBe(1);
    expect(runStep("local-sonar: PASS - no unresolved finding.", 0).status).toBe(0);
  });

  it("says not measured, never red, when the analyzer gave no verdict", () => {
    for (const output of ["EXECUTION FAILURE", "local-sonar: FAIL - the payload is empty"]) {
      const result = runStep(output, 1);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Not measured");
    }
  });

  it("ends a hung analyzer before the job's own limit would", () => {
    const { limit } = runStep("local-sonar: PASS - no unresolved finding.", 0);

    expect(limit).toMatch(/^\d+m$/u);
    expect(Number.parseInt(limit, 10)).toBeLessThan(job["timeout-minutes"]);
  });

  it("leaves whole-file shell findings out, so they cannot end the run before a verdict", () => {
    const runner = readFileSync(
      join(import.meta.dirname, "../../docker/gates/run-sonar.sh"),
      "utf8",
    );
    expect(runner).toContain("if ((!new_lines)) && [[ ${#shell_files[@]} -gt 0 ]]; then");
  });

  // SonarCloud publishes every analysis it is given on the pull request, and one without coverage
  // reads as passed with 0.0 % coverage.
  it("asks SonarCloud nothing and holds no credential", () => {
    const text = JSON.stringify(job);

    expect(text).not.toContain("sonar-scanner");
    expect(text).not.toContain("secrets.");
    expect(text).not.toContain("SONAR_TOKEN");
    expect(job.concurrency).toBeUndefined();
    expect(step.if).toBe(
      "matrix.check == 'advice' && github.event_name == 'pull_request' && github.base_ref == 'dev'",
    );
    expect(job.strategy.matrix.check).toContain("advice");
    expect(workflow.jobs["coverage-sonar"].needs).not.toContain("quality");
  });

  it("never turns the workflow run red, and only the advice steps may fail", () => {
    expect(job["continue-on-error"]).toBeUndefined();
    const soft = job.steps.filter((entry) => entry["continue-on-error"] !== undefined);
    expect(soft.map((entry) => entry.name)).toEqual([
      "Build the packages for the local analyzer",
      "Report Sonar findings on new lines",
    ]);
    for (const entry of soft) expect(entry.if).toMatch(/^matrix\.check == 'advice' && /u);
  });
});
