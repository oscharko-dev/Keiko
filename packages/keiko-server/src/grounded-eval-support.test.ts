import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitProcessOptions, GitProcessResult } from "@oscharko-dev/keiko-git";
import { describe, expect, it } from "vitest";
import {
  CONNECTED_FIXTURE_TEST_TIMEOUT_MS,
  materializeConnectedFixture,
} from "./grounded-eval-support.js";

const OK: GitProcessResult = {
  exitCode: 0,
  signal: null,
  stdout: "",
  stderr: "",
  truncated: false,
};

function fixtureRoot(onTestFinished: (fn: () => void) => void): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-connected-fixture-"));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

// Dev run on 3dace7247: a loaded CI runner took longer than the former three-second bound for one
// of the fixture's local Git commands, and the error did not say which one or why.
describe("connected retrieval fixture repository", () => {
  it("gives each local Git command a bound only a hung Git reaches", async ({ onTestFinished }) => {
    const seen: GitProcessOptions[] = [];
    await materializeConnectedFixture(
      fixtureRoot(onTestFinished),
      { ".git/HEAD": "fixture", "README.md": "fixture" },
      (_args, options) => {
        seen.push(options);
        return Promise.resolve(OK);
      },
    );
    expect(seen).toHaveLength(3);
    for (const options of seen) expect(options.timeoutMs).toBeGreaterThanOrEqual(30_000);
  });

  // The suites that build this fixture run under CONNECTED_FIXTURE_TEST_TIMEOUT_MS: it must outlast
  // every bounded command together, or a hung Git ends as a generic test timeout (#4662 review).
  it("lets a suite outlast all three bounded commands", async ({ onTestFinished }) => {
    let bounds = 0;
    await materializeConnectedFixture(
      fixtureRoot(onTestFinished),
      { ".git/HEAD": "fixture", "README.md": "fixture" },
      (_args, options) => {
        bounds += options.timeoutMs;
        return Promise.resolve(OK);
      },
    );
    expect(bounds).toBeGreaterThan(0);
    expect(CONNECTED_FIXTURE_TEST_TIMEOUT_MS).toBeGreaterThan(bounds);
  });

  const failures: readonly (readonly [GitProcessResult, string])[] = [
    [{ ...OK, exitCode: null, truncated: true, timedOut: true }, "add timed out"],
    [{ ...OK, truncated: true }, "add output cut"],
    [{ ...OK, exitCode: 128 }, "add exit 128"],
    [{ ...OK, exitCode: null, signal: "SIGKILL" }, "add signal SIGKILL"],
  ];
  for (const [failure, cause] of failures) {
    it(`names the failed command and its cause: ${cause}`, async ({ onTestFinished }) => {
      const run = materializeConnectedFixture(
        fixtureRoot(onTestFinished),
        { ".git/HEAD": "fixture", "README.md": "fixture" },
        (args) => Promise.resolve(args.includes("add") ? failure : OK),
      );
      await expect(run).rejects.toThrow(
        `Connected retrieval fixture Git initialization failed: ${cause}`,
      );
    });
  }

  it("writes no repository for a fixture without Git", async ({ onTestFinished }) => {
    let calls = 0;
    await materializeConnectedFixture(
      fixtureRoot(onTestFinished),
      { "README.md": "fixture" },
      () => {
        calls += 1;
        return Promise.resolve(OK);
      },
    );
    expect(calls).toBe(0);
  });
});
