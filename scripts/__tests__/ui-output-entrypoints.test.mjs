// The command lines of the UI output checks and of the UI build, run in this process. Some tests start
// the checks as programs, but no coverage is measured across processes, and none starts the UI build.
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const scripts = resolve(fileURLToPath(new URL("..", import.meta.url)));
const argv = process.argv;
const printed = [];

function mock(path, factory) {
  vi.doMock(path, factory);
}

beforeEach(() => {
  vi.resetModules();
  printed.length = 0;
  vi.spyOn(console, "log").mockImplementation((line) => printed.push(line));
  vi.spyOn(console, "error").mockImplementation((line) => printed.push(line));
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = 0;
  vi.restoreAllMocks();
  for (const path of MOCKED) vi.doUnmock(path);
});

const MOCKED = [
  "node:child_process",
  "node:fs",
  "node:fs/promises",
  "@oscharko-dev/keiko-server",
  "../lib/ui-output-freshness.mjs",
  "../lib/ui-dependency-build.mjs",
  "../editor-release-evidence.mjs",
  "../check-ui-static-js-compat.mjs",
  "../transpile-ui-static-js.mjs",
  "../ui-static-cleanup.mjs",
];

describe("check-ui-output-fresh", () => {
  async function start(args, { problem, status = 0 } = {}) {
    const asked = vi.fn(() => problem);
    const spawn = vi.fn(() => ({ status }));
    mock("../lib/ui-output-freshness.mjs", () => ({ uiOutputProblem: asked }));
    mock("node:child_process", () => ({ spawnSync: spawn }));
    process.argv = [process.execPath, "check-ui-output-fresh.mjs", ...args];
    process.exitCode = 0;
    await import("../check-ui-output-fresh.mjs");
    return { asked, spawn, code: process.exitCode };
  }

  it("judges the named folder", async () => {
    const run = await start(["/checkout"]);
    expect(run).toMatchObject({ code: 0 });
    expect(run.asked).toHaveBeenCalledWith(resolve("/checkout"));
    expect(run.spawn).not.toHaveBeenCalled();
  });

  it("judges its own checkout without a folder, and prints why it refuses", async () => {
    const run = await start([], { problem: "build the UI" });
    expect(run.code).toBe(1);
    expect(run.asked).toHaveBeenCalledWith(resolve(scripts, ".."));
    expect(printed).toEqual(["ui-output check failed: build the UI"]);
  });

  it("starts the wrapped check after the question, with its status", async () => {
    const run = await start(["--before", "wrapped.mjs", "--require-static-export"], { status: 7 });
    expect(run.code).toBe(7);
    expect(run.asked).toHaveBeenCalledTimes(1);
    expect(run.spawn).toHaveBeenCalledWith(
      process.execPath,
      ["wrapped.mjs", "--require-static-export"],
      { stdio: "inherit" },
    );
  });

  it("does not ask for a wrapped check that reads no export, and fails one that was killed", async () => {
    const run = await start(["--before", "wrapped.mjs"], { problem: "stale", status: null });
    expect(run.code).toBe(1);
    expect(run.asked).not.toHaveBeenCalled();
  });

  it("starts nothing for an outdated export", async () => {
    const run = await start(["--before", "wrapped.mjs", "--require-static-export"], {
      problem: "stale",
    });
    expect(run.code).toBe(1);
    expect(run.spawn).not.toHaveBeenCalled();
  });

  it("fails when --before names no script", async () => {
    const run = await start(["--before"]);
    expect(run.code).toBe(1);
    expect(printed).toEqual(["ui-output check failed: --before names no script to run."]);
  });
});

describe("check-editor-evidence-origin, started on its own", () => {
  const EVIDENCE = "docs/release/1209-bundle-evidence.json";
  const evidence = (changes = {}) => ({
    editorRuntimeChunks: [],
    workers: [],
    measurementSha256: "a",
    b1: { ok: true },
    b2: { ok: true },
    b3: { ok: true },
    ...changes,
  });

  async function start({ committed = evidence(), measured = evidence(), stale } = {}) {
    const measure = vi.fn(() => measured);
    mock("node:fs", async (original) => {
      const fs = await original();
      const read = (path, options) =>
        path === EVIDENCE ? JSON.stringify(committed) : fs.readFileSync(path, options);
      return { ...fs, readFileSync: read };
    });
    mock("../lib/ui-output-freshness.mjs", () => ({ uiOutputProblem: () => stale }));
    mock("../editor-release-evidence.mjs", () => ({ measureReleaseEvidence: measure }));
    process.argv = [process.execPath, resolve(scripts, "check-editor-evidence-origin.mjs")];
    process.exitCode = 0;
    await import("../check-editor-evidence-origin.mjs");
    return { measure, code: process.exitCode };
  }

  it("passes evidence that describes the build", async () => {
    const run = await start();
    expect(run.code).toBe(0);
    expect(printed.join("\n")).toContain(`${EVIDENCE}: PASS`);
  });

  it("fails evidence that does not describe the build in this folder", async () => {
    const run = await start({ measured: evidence({ workers: [{ path: "w.js", rawBytes: 1 }] }) });
    expect(run.code).toBe(1);
    expect(printed[0]).toContain("does not describe the current editor bundle");
    expect(run.measure).toHaveBeenCalledWith(process.cwd());
  });

  it("fails a build over its budget", async () => {
    const over = evidence({ b2: { ok: false } });
    const run = await start({ committed: over, measured: over });
    expect(run.code).toBe(1);
    expect(printed).toEqual([`${EVIDENCE}: FAIL - the build exceeds the budget b2.`]);
  });

  it("does not measure an outdated export", async () => {
    const run = await start({ stale: "build the UI" });
    expect(run.code).toBe(1);
    expect(run.measure).not.toHaveBeenCalled();
    expect(printed).toEqual([`${EVIDENCE}: FAIL - build the UI`]);
  });
});

describe("build-ui", () => {
  async function build({ status = 0 } = {}) {
    const order = [];
    const step = (name, answer) =>
      vi.fn(() => {
        order.push(name);
        return answer;
      });
    const stamp = vi.fn(() => order.push("stamp"));
    mock("node:child_process", () => ({ spawnSync: step("npm", { status }) }));
    mock("node:fs/promises", () => ({
      access: vi.fn(async () => undefined),
      cp: step("copy"),
      mkdir: vi.fn(async () => undefined),
      readdir: vi.fn(async () => []),
      readFile: vi.fn(async () => ""),
      writeFile: step("csp"),
      rm: vi.fn(async () => undefined),
    }));
    mock("@oscharko-dev/keiko-server", () => ({ extractInlineScriptHashes: () => [] }));
    mock("../lib/ui-output-freshness.mjs", () => ({
      uiInputDigest: step("digest", "digest-of-the-sources"),
      writeUiInputStamp: stamp,
    }));
    mock("../lib/ui-dependency-build.mjs", () => ({ compileUiDependencies: step("compile") }));
    mock("../check-ui-static-js-compat.mjs", () => ({
      checkUiStaticJavaScriptCompatibility: step("compat"),
    }));
    mock("../transpile-ui-static-js.mjs", () => ({
      transpileUiStaticJavaScript: step("transpile"),
    }));
    mock("../ui-static-cleanup.mjs", () => ({
      removeRuntimeJavaScriptSourceMaps: vi.fn(async () => ["a.js.map"]),
    }));
    const done = import("../build-ui.mjs");
    return { done, order, stamp };
  }

  it("takes the digest before it compiles and stamps it after the last step", async () => {
    const run = await build();
    await run.done;
    expect(run.order).toEqual([
      "digest",
      "compile",
      "npm",
      "copy",
      "transpile",
      "compat",
      "csp",
      "stamp",
    ]);
    expect(run.stamp).toHaveBeenCalledWith(resolve(scripts, ".."), "digest-of-the-sources");
  });

  it("leaves no stamp when the build fails", async () => {
    const run = await build({ status: 1 });
    await expect(run.done).rejects.toThrow("exited with 1");
    expect(run.stamp).not.toHaveBeenCalled();
  });
});
