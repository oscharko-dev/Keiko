import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = resolve("scripts/testing/release-lab/run-as-macos-account.sh");

// The script calls programs only a Mac has, so each one is a stand-in that writes down its call.
describe.skipIf(process.platform === "win32")("the account a macOS case runs as", () => {
  let root;
  let calls;

  const program = (name, body) =>
    writeFileSync(join(root, "bin", name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  const log = (name) => `echo "${name} $*" >> "${calls}"`;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "keiko-macos-account-"));
    calls = join(root, "calls");
    mkdirSync(join(root, "bin"));
    writeFileSync(calls, "");
    program("stat", "echo person");
    program("id", "echo person");
    program("getconf", `echo "${root}"`);
    program("dseditgroup", log("dseditgroup"));
    program("dsmemberutil", ":");
    program("node", `${log("node")}\nexit 7`);
    program(
      "sudo",
      'while [ "$1" = -u ] || [ "$1" = -H ]; do [ "$1" = -u ] && shift; shift; done\nexec "$@"',
    );
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (environment = {}) =>
    spawnSync("/bin/bash", [SCRIPT, "--signed-in", "case.mjs", "two words"], {
      encoding: "utf8",
      env: {
        PATH: `${join(root, "bin")}:/usr/bin:/bin`,
        HOME: root,
        GITHUB_WORKSPACE: root,
        GITHUB_SHA: "a",
        GITHUB_RUN_ID: "1",
        GITHUB_RUN_ATTEMPT: "1",
        RUNNER_ENVIRONMENT: "github-hosted",
        ...environment,
      },
    });
  const recorded = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);

  it("takes the desktop account out of the admin group for the case and reports its exit", () => {
    expect(run().status).toBe(7);
    expect(recorded()).toEqual([
      "dseditgroup -o edit -d person -t user admin",
      "node case.mjs two words",
      "dseditgroup -o edit -a person -t user admin",
    ]);
  });

  it("never runs the case when the membership stays", () => {
    program("dseditgroup", `${log("dseditgroup")}\n[ "$3" = -a ]`);
    expect(run().status).not.toBe(0);
    expect(recorded().some((call) => call.startsWith("node"))).toBe(false);
  });

  it.each([
    ["a machine that is not disposable", { RUNNER_ENVIRONMENT: "self-hosted" }, "person"],
    ["a desktop of somebody else", {}, "root"],
  ])("refuses %s", (_name, environment, desktop) => {
    program("stat", `echo ${desktop}`);
    const refused = run(environment);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("expected a disposable machine");
    expect(recorded()).toEqual([]);
  });
});
