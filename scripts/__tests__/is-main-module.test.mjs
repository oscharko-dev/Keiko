import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { URL, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { isMainModule } from "../lib/is-main-module.mjs";

// Keep the existing per-case bound for direct-entry proofs on a busy test worker.
const DIRECT_CLI_ENTRY_TEST_TIMEOUT_MS = 60_000;

describe("isMainModule", () => {
  it("is true when import.meta.url matches the canonical URL for a plain path", () => {
    const argv1 = "/repo/scripts/check-adr-index.mjs";
    expect(isMainModule(pathToFileURL(argv1).href, argv1)).toBe(true);
  });

  it("is false when the module was imported rather than executed directly", () => {
    expect(isMainModule("file:///repo/scripts/check-adr-index.mjs", "/repo/other-script.mjs")).toBe(
      false,
    );
  });

  it("is false when argv1 is undefined (e.g. a REPL or worker context)", () => {
    expect(isMainModule("file:///repo/scripts/check-adr-index.mjs", undefined)).toBe(false);
  });

  it("matches a path containing a space, unlike naive file:// string interpolation", () => {
    const argv1 = "/repo/has space/check-adr-index.mjs";
    const naiveInterpolation = `file://${argv1}`;
    expect(isMainModule(pathToFileURL(argv1).href, argv1)).toBe(true);
    // Prove this is a real bug class, not a hypothetical: naive interpolation actually
    // disagrees with the canonical URL for exactly this input.
    expect(naiveInterpolation).not.toBe(pathToFileURL(argv1).href);
  });

  it("matches a path containing %, #, and ?, unlike naive file:// string interpolation", () => {
    for (const argv1 of [
      "/repo/has%percent/check-adr-index.mjs",
      "/repo/has#hash/check-adr-index.mjs",
      "/repo/has?query/check-adr-index.mjs",
    ]) {
      const naiveInterpolation = `file://${argv1}`;
      expect(isMainModule(pathToFileURL(argv1).href, argv1)).toBe(true);
      expect(naiveInterpolation).not.toBe(pathToFileURL(argv1).href);
    }
  });

  it("defaults argv1 to the real process.argv[1] when not supplied", () => {
    // process.argv[1] under the vitest worker is this test file (or a runner shim), never
    // the module under test, so calling with only the URL argument must return false.
    expect(isMainModule("file:///not-the-real-entry-point.mjs")).toBe(false);
  });

  it("runs a real module through a directory link and preserves its exit status", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-main-module-")));
    const directory = join(root, "actual");
    const alias = join(root, "directory link");
    const helper = new URL("../lib/started-directly.mjs", import.meta.url).href;
    try {
      mkdirSync(directory);
      symlinkSync(directory, alias, process.platform === "win32" ? "junction" : "dir");
      writeFileSync(
        join(directory, "entry.mjs"),
        `import { startedDirectly } from ${JSON.stringify(helper)};
if (startedDirectly(import.meta)) {
  process.stdout.write("entry ran");
  process.exitCode = 17;
}
`,
      );
      const shell = { cwd: root, encoding: "utf8" };
      for (const location of [directory, alias]) {
        expect(spawnSync(process.execPath, [join(location, "entry.mjs")], shell)).toMatchObject({
          status: 17,
          stdout: "entry ran",
          stderr: "",
        });
      }

      const entry = pathToFileURL(join(alias, "entry.mjs")).href;
      const importEntry = `await import(${JSON.stringify(entry)})`;
      for (const args of [
        [],
        ["missing.mjs"],
        ["--not-a-path"],
        [directory],
        [join(alias, "entry.mjs")],
      ]) {
        expect(
          spawnSync(
            process.execPath,
            ["--input-type=module", "-e", importEntry, "--", ...args],
            shell,
          ),
        ).toMatchObject({ status: 0, stdout: "", stderr: "" });
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
});

// Node decides the entry point when it starts the process. Importing these scripts in
// the worker cannot exercise that branch. Invalid CLI inputs reach the regular refusal
// path without starting measurement, writing an export, or making a remote request.
describe("isMainModule call sites actually fire their CLI entry on direct execution", () => {
  it.each([
    ["../check-adr-index.mjs", [], 0, "check:adr-index OK"],
    ["../check-mutation-scope.mjs", [], 1, "--base and --head are required."],
    [
      "../check-mutation-quality.mjs",
      ["--strict", "--minimum-score", "invalid"],
      1,
      "--minimum-score must be a non-negative number",
    ],
    ["../check-lcov-source-mapping.mjs", [], 1, "--base is required."],
    [
      "../check-sonar-pr-quality-gate.mjs",
      [],
      1,
      "SONAR_PULL_REQUEST and SONAR_HEAD_SHA are required.",
    ],
    [
      "../check-ui-static-js-compat.mjs",
      ["--unsupported-override"],
      1,
      "UI static root CLI overrides are not supported",
    ],
    ["../perf-evidence-gate.mjs", ["--unsupported"], 2, "usage: perf-evidence-gate.mjs"],
    [
      "../transpile-ui-static-js.mjs",
      ["--unsupported-override"],
      1,
      "UI static root CLI overrides are not supported",
    ],
  ])(
    "%s",
    (relativePath, args, status, message) => {
      const script = resolve(import.meta.dirname, relativePath);
      const run = spawnSync(process.execPath, [script, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          SONAR_PULL_REQUEST: undefined,
          SONAR_HEAD_SHA: undefined,
        },
      });
      expect(run.status).toBe(status);
      expect(run.stdout + run.stderr).toContain(message);
    },
    DIRECT_CLI_ENTRY_TEST_TIMEOUT_MS,
  );
});
