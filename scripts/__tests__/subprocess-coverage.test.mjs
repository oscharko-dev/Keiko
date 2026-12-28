import { pathToFileURL } from "node:url";
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import coverageModule, { assertComplete, childProfiles } from "../lib/subprocess-coverage.mjs";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";

// Exercise the CLI directly without importing its entry point into the test.
describe("subprocess coverage", () => {
  it("executes the CLI on the invalid-base exit without importing it", () => {
    const script = "scripts/check-release-pr-evidence.mjs";
    let result;
    try {
      execFileSync(process.execPath, [script], {
        env: { ...process.env, KEIKO_PR_BASE_SHA: "invalid" },
        stdio: "pipe",
      });
    } catch (error) {
      result = error;
    }
    expect(result.status).toBe(2);
    expect(result.stdout.toString()).toContain("base commit");
  });
  it("deduplicates child script URLs and preserves cold edges", () => {
    const source =
      'import { coverageSelection } from "./scripts/lib/ci-test-selection.mjs"; coverageSelection("");';
    for (let i = 0; i < 2; i += 1)
      expect(
        execFileSync(process.execPath, ["--input-type=module", "-e", source], { encoding: "utf8" }),
      ).toBe("");
  });
});

it("retains V8 functions and zero counts from children and skips runtime internals", () => {
  const directory = mkdtempSync(join(tmpdir(), "child-coverage-"));
  try {
    const root = join(directory, "source with spaces");
    const script = pathToFileURL(join(root, "scripts", "only child.mjs")).href;
    const functions = [
      {
        functionName: "",
        isBlockCoverage: true,
        ranges: [
          { startOffset: 0, endOffset: 36, count: 1 },
          { startOffset: 11, endOffset: 32, count: 0 },
        ],
      },
    ];
    const entry = { url: script, functions };
    const urls = [
      "node:internal/errors",
      "data:123",
      "file:///scripts-other/a.mjs",
      ...[
        "scripts/folder/__tests__/parent.mjs",
        "scripts/node_modules/no.js",
        "scripts/x.json",
        "other/scripts/tool.mjs",
      ].map((name) => pathToFileURL(join(root, name)).href),
    ];
    const write = (name, profile) =>
      writeFileSync(join(directory, name), JSON.stringify({ result: profile }));
    write("coverage-1-2-3.json", [entry, ...urls.map((url) => ({ ...entry, url }))]);
    write("coverage-1-2-4.json", [{ ...entry, url: "node:fs" }]);
    write("ignore-me.json", [entry]);
    const reports = [];
    childProfiles(directory, root, (name, profile) => reports.push([name, profile.result]));
    expect(reports).toEqual([["coverage-1-2-3.json", [entry]]]);
    writeFileSync(join(directory, "coverage-1-2-5.json"), "truncated");
    expect(() => childProfiles(directory, root, () => undefined)).toThrow(SyntaxError);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it("reports an interrupted Node write and credits only complete scripts before it", () => {
  const directory = mkdtempSync(join(tmpdir(), "interrupted-node-"));
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  try {
    const url = pathToFileURL(join(directory, "scripts", "complete.mjs")).href;
    const complete = { scriptId: "9", url, functions: [] };
    const interrupted = JSON.stringify({ result: [complete, { scriptId: "10", url }] }).slice(
      0,
      -6,
    );
    writeFileSync(join(directory, "coverage-2-3-4.json"), interrupted);
    writeFileSync(
      join(directory, "coverage-2-3-5.json"),
      '{"result":[{"scriptId":"1","url":"node:fs',
    );
    const reports = [];
    childProfiles(directory, directory, (_, profile) => reports.push(profile.result));
    expect(reports).toEqual([[complete]]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("incomplete V8 profile"));
    writeFileSync(join(directory, "coverage-2-3-6.json"), '{"result":[{"scriptId":1,FALSE}]}');
    expect(() => childProfiles(directory, directory, () => undefined)).toThrow(SyntaxError);
  } finally {
    warn.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps the last complete V8 script even when the stream ends before a separator", () => {
  const directory = mkdtempSync(join(tmpdir(), "last-script-"));
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
  try {
    const url = pathToFileURL(join(directory, "scripts", "last.mjs")).href;
    const complete = { scriptId: "7", url, functions: [{ functionName: '}"[{', ranges: [] }] };
    const prefix = JSON.stringify({ result: [complete] }).slice(0, -2);
    for (const tail of ["", ",", "]," + '"source-map-cache":{"incomplete":"']) {
      writeFileSync(join(directory, "coverage-2-3-7.json"), prefix + tail);
      const receive = vi.fn();
      childProfiles(directory, directory, receive);
      expect(receive).toHaveBeenCalledWith("coverage-2-3-7.json", { result: [complete] });
    }
  } finally {
    warn.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("keeps raw V8 offsets apart until the maps are merged", async () => {
  const context = { config: { root: process.cwd() }, provide: vi.fn(), onClose: vi.fn() };
  const received = vi.fn();
  const native = {
    initialize: vi.fn(),
    transformFile: () => ({ code: "vite wrapper" }),
    onAfterSuiteRun: received,
    generateCoverage: vi.fn(() => ({ mapped: true })),
    convertCoverage: async () => ({ files: () => [] }),
    isIncluded: () => true,
  };
  const v8 = (await import("@vitest/coverage-v8")).default;
  const get = vi.spyOn(v8, "getProvider").mockResolvedValue(native);
  try {
    const provider = await coverageModule.getProvider();
    await provider.initialize(context);
    const directory = context.provide.mock.calls[0][1];
    const url = pathToFileURL(join(process.cwd(), "scripts/arch-check-negative.mjs")).href;
    writeFileSync(
      join(directory, "coverage-8-7-6.json"),
      JSON.stringify({ result: [{ url, functions: [] }] }),
    );
    expect(await provider.generateCoverage({})).toEqual({ mapped: true });
    expect(received).toHaveBeenCalledOnce();
    const { environment, coverage } = received.mock.calls[0][0];
    expect(provider.transformFile("x", {}, "node")).toEqual({ code: "vite wrapper" });
    expect(provider.transformFile("x", {}, environment)).toBeNull();
    await expect(provider.convertCoverage(coverage, {}, environment)).rejects.toThrow(
      /could not map/u,
    );
    expect(await provider.convertCoverage(coverage, {}, "node")).toBeTruthy();
    expect(() =>
      assertComplete(
        { isIncluded: () => true },
        { files: () => [join(process.cwd(), "scripts", "arch-check-negative.mjs")] },
        coverage.result,
      ),
    ).not.toThrow();
    expect(readdirSync(directory)).toEqual([]);
    await provider.generateCoverage({});
    expect(received).toHaveBeenCalledOnce();
    writeFileSync(
      join(directory, "coverage-8-7-7.json"),
      JSON.stringify({ result: [{ url, functions: [] }] }),
    );
    await provider.generateCoverage({});
    expect(received).toHaveBeenCalledTimes(2);
    context.onClose.mock.calls[0][0]();
    expect(() => readdirSync(directory)).toThrow();
  } finally {
    get.mockRestore();
  }
});
