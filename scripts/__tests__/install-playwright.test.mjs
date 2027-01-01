import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, expect, it, vi } from "vitest";

import {
  executeInstallPlaywrightCli,
  exitStatusOf,
  installPlaywright,
  mirrorsOf,
} from "../install-playwright.mjs";

const MIRRORS = "http://azure.archive.ubuntu.com/ubuntu/\tpriority:1\n# spare\n";

// `statuses` answers the apt attempts in order; every other command succeeds unless named.
function host({ statuses = [0], browserStatus = 0, mirrorFile = true, platform = "linux" } = {}) {
  const calls = [];
  const log = vi.fn();
  let clock = 0;
  const options = {
    exists: () => mirrorFile,
    log,
    now: () => (clock += 5_000),
    platform,
    playwright: "cli.js",
    node: "node",
    read: () => MIRRORS,
    run: (command, args, input) => {
      calls.push({ command, args, input });
      if (args.includes("install-deps")) return statuses.shift();
      return args.includes("install") ? browserStatus : 0;
    },
  };
  const said = () => log.mock.calls.map(([line]) => line);
  return { calls, options, said };
}

const aptAttempts = (calls) => calls.filter((call) => call.args.includes("install-deps"));

describe("installing a Playwright browser in a hosted job", () => {
  it("installs the packages once, bounded, then the browser without sudo", () => {
    const run = host();

    installPlaywright("firefox", run.options);

    expect(run.calls).toEqual([
      {
        command: "sudo",
        args: ["timeout", "--kill-after=30", "240", "node", "cli.js", "install-deps", "firefox"],
        input: undefined,
      },
      { command: "node", args: ["cli.js", "install", "firefox"], input: undefined },
    ]);
  });

  it("names the source and the time of each attempt", () => {
    const run = host({ statuses: [124, 0] });

    installPlaywright("webkit", run.options);

    expect(run.said()).toEqual([
      "install-playwright: apt attempt 1/2 from http://azure.archive.ubuntu.com/ubuntu/",
      "install-playwright: apt attempt 1/2 was stopped at its time limit after 5 s",
      "install-playwright: apt attempt 2/2 from http://azure.archive.ubuntu.com/ubuntu/",
      "install-playwright: apt attempt 2/2 succeeded after 5 s",
    ]);
  });

  it.each([124, 137, 100])("takes the Ubuntu archive after exit %s", (status) => {
    const run = host({ statuses: [status, 0] });

    installPlaywright("chromium", run.options);

    const rewrite = run.calls.find((call) => call.args[0] === "tee");
    expect(rewrite).toEqual({
      command: "sudo",
      args: ["tee", "/etc/apt/apt-mirrors.txt"],
      input: "https://archive.ubuntu.com/ubuntu/\n",
    });
    const order = run.calls.map((call) =>
      call.args.find((arg) => /^(?:pkill|tee|dpkg|install(?:-deps)?)$/u.test(arg)),
    );
    expect(order).toEqual(["install-deps", "pkill", "dpkg", "tee", "install-deps", "install"]);
  });

  it("kills what still holds the package lock and bounds the repair", () => {
    const run = host({ statuses: [137, 0] });

    installPlaywright("firefox", run.options);

    expect(run.calls[1].args).toEqual(["pkill", "-KILL", "-x", "apt-get|dpkg"]);
    expect(run.calls[2].args).toEqual([
      "timeout",
      "--kill-after=30",
      "240",
      "dpkg",
      "--configure",
      "-a",
    ]);
  });

  it.each([
    [{ status: 0, signal: null }, 0],
    [{ status: 100, signal: null }, 100],
    [{ status: null, signal: "SIGKILL" }, 137],
    [{ status: null, signal: "SIGTERM" }, 1],
    [{ status: null, signal: null }, 1],
  ])("reads the exit status of %o", (result, status) => {
    expect(exitStatusOf(result)).toBe(status);
  });

  it("is red when both sources fail, and installs no browser", () => {
    const run = host({ statuses: [124, 100] });

    expect(() => installPlaywright("firefox", run.options)).toThrow("either apt source");
    expect(aptAttempts(run.calls)).toHaveLength(2);
    expect(run.calls.some((call) => call.args.includes("install"))).toBe(false);
  });

  it("retries on the configured sources where the image has no mirror list", () => {
    const run = host({ statuses: [1, 0], mirrorFile: false });

    installPlaywright("firefox", run.options);

    expect(run.calls.some((call) => /^(?:tee|pkill)$/u.test(call.args[0]))).toBe(false);
    expect(run.said()[0]).toContain("from the configured apt sources");
  });

  it("asks for no system packages outside Linux", () => {
    const run = host({ platform: "darwin" });

    installPlaywright("chromium", run.options);

    expect(run.calls.map((call) => call.args)).toEqual([["cli.js", "install", "chromium"]]);
  });

  it("is red when the browser cannot be installed", () => {
    const run = host({ browserStatus: 1 });

    expect(() => installPlaywright("firefox", run.options)).toThrow("could not install firefox");
  });

  it.each([undefined, "", "opera", "firefox; true"])("refuses the browser %s", (browser) => {
    const run = host();

    expect(() => installPlaywright(browser, run.options)).toThrow("name one browser");
    expect(run.calls).toEqual([]);
  });

  it("reads the mirror addresses without priorities and comments", () => {
    expect(mirrorsOf(MIRRORS)).toEqual(["http://azure.archive.ubuntu.com/ubuntu/"]);
  });

  it("turns a failure into one FAIL line and exit code 1", () => {
    const error = vi.fn();
    const setExitCode = vi.fn();
    const install = () => {
      throw new Error("no source.");
    };

    executeInstallPlaywrightCli({ argv: ["firefox"], error, install, setExitCode });

    expect(error).toHaveBeenCalledWith("install-playwright: FAIL - no source.");
    expect(setExitCode).toHaveBeenCalledWith(1);
  });
});

function workflowText(name) {
  return readFileSync(join(import.meta.dirname, "../../.github/workflows", name), "utf8");
}

describe("the browser jobs of the pull-request workflow", () => {
  const workflow = workflowText("ci.yml");

  const installSteps = Object.values(parse(workflow).jobs).flatMap((job) =>
    job.steps
      .filter((step) => step.run?.includes("node scripts/install-playwright.mjs"))
      .map((step) => ({ step, job })),
  );

  it("install their browsers through this script only", () => {
    expect(workflow).not.toContain("playwright install");
    expect(installSteps).toHaveLength(4);
  });

  it("bound each install step well below the job limit", () => {
    for (const { step, job } of installSteps) {
      expect(step["timeout-minutes"]).toBeLessThanOrEqual(25);
      expect(step["timeout-minutes"]).toBeLessThan(job["timeout-minutes"]);
    }
  });
});

describe("the browser jobs on Linux outside the pull request", () => {
  it.each(["e2e-extended.yml", "test-stability.yml"])("%s uses the script too", (name) => {
    expect(workflowText(name)).not.toMatch(/playwright(?:\/cli\.js)? install/u);
    expect(workflowText(name)).toContain("node scripts/install-playwright.mjs chromium");
  });
});
