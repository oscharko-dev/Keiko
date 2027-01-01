import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import {
  DEBUG_LAUNCH_CONFIG,
  GENERAL_CONFIG,
  MUTATION_PARTS,
  partConfig,
  partReport,
} from "../lib/security-mutation-parts.mjs";
import { strykerPlugins } from "../lib/security-mutation-load-reporter.mjs";
import { main, NOT_MEASURED } from "../run-security-mutation-suite.mjs";

const config = (path) => JSON.parse(readFileSync(path, "utf8"));
const parts = MUTATION_PARTS.map((part) => [part.id, partConfig(part)]);
/** A mutated file or slice of one, as Stryker reads it. */
const sliceOf = (pattern) => {
  const [path, range] = pattern.split(":");
  return { path, range: range?.split("-").map(Number) };
};

describe("mutation measurement diagnostics", () => {
  it("retains progress at the last heartbeat even if the runner never finishes", () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const Reporter = strykerPlugins[0].injectableClass;
    const reporter = new Reporter(() => ({ status: 1 }));
    try {
      reporter.onMutationTestingPlanReady({
        mutantPlans: [{ mutant: {} }, { mutant: {} }, { mutant: {} }],
      });
      reporter.onMutantTested({ status: "Timeout", replacement: "private" });
      reporter.onMutantTested({ status: "Killed" });
      vi.advanceTimersByTime(30_000);
      const sample = JSON.parse(log.mock.calls.at(-1)[0].slice("mutation-part-load: ".length));
      expect(sample).toMatchObject({ stage: "sample", planned: 3, completed: 2, timeouts: 1 });
      expect(JSON.stringify(sample)).not.toContain("private");
    } finally {
      reporter.wrapUp();
      log.mockRestore();
      vi.useRealTimers();
    }
  });

  it("counts the runner and nested workers without counting other jobs on the machine", () => {
    const pid = process.pid;
    const otherParent = pid + 1;
    const ps = [
      `${otherParent} 0 65536 99.0`,
      `${pid} ${otherParent} 1024 5.2`,
      `${pid + 2} ${pid} 2048 100.0`,
      `${pid + 3} ${pid + 2} 4096 81.7`,
      `${pid + 4} ${otherParent} 7168 100.0`,
      "read error",
    ];
    const spawn = vi
      .fn()
      .mockReturnValueOnce({ status: 0, stdout: ps.join("\n") })
      .mockReturnValueOnce({ status: 0, stdout: ps[0] });
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const Reporter = strykerPlugins[0].injectableClass;
    try {
      const reporter = new Reporter(spawn);
      reporter.onMutationTestingPlanReady({
        mutantPlans: [{ mutant: { static: true }, netTime: 3 }, { mutant: {} }],
      });
      reporter.wrapUp();
      const samples = output.mock.calls.map(([line]) =>
        JSON.parse(line.slice("mutation-part-load: ".length)),
      );
      expect(samples).toEqual([
        expect.objectContaining({
          stage: "start",
          processTree: { processes: 3, rssMiB: 7, cpuPercent: 187 },
        }),
        { stage: "plan", mutants: 2, staticMutants: 1, estimatedTestMs: 3 },
        expect.objectContaining({ stage: "finish", processTree: null }),
      ]);
    } finally {
      output.mockRestore();
    }
  });
});

describe("the parts of the security mutation scope", () => {
  it("mutates every source of both configurations in exactly one part", () => {
    const scope = [
      ...new Set([...config(GENERAL_CONFIG).mutate, ...config(DEBUG_LAUNCH_CONFIG).mutate]),
    ];

    const mutated = parts.flatMap(([, { mutate }]) => mutate.map(sliceOf));
    const whole = mutated.filter(({ range }) => range === undefined).map(({ path }) => path);
    const sliced = Map.groupBy(
      mutated.filter(({ range }) => range !== undefined),
      ({ path }) => path,
    );
    expect([...whole, ...sliced.keys()].toSorted()).toEqual(scope.toSorted());
    for (const [path, slices] of sliced) {
      const lines = readFileSync(path, "utf8").split("\n");
      expect(slices.map(({ range: [first] }) => first)).toEqual([
        1,
        ...slices.slice(0, -1).map(({ range: [, last] }) => last + 1),
      ]);
      expect(slices.at(-1).range[1]).toBe(lines.length);
      // Stryker drops a mutant across a cut, so no statement may lie on both sides of one.
      for (const { range } of slices.slice(1)) {
        const [before, after] = lines.slice(range[0] - 2, range[0]);
        expect(before).toBe("");
        expect(after).toMatch(
          /^(?:export |async |function |const |interface |type |class |\/[/*])/u,
        );
      }
    }
  });

  it("lists no source that only passes on another module", () => {
    // Stryker writes no mutants for a file of imports and re-exports, and a part whose report
    // misses a listed file counts as not measured.
    const passesOn = (path) =>
      ts
        .createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest)
        .statements.every((node) => ts.isImportDeclaration(node) || ts.isExportDeclaration(node));
    const listed = [GENERAL_CONFIG, DEBUG_LAUNCH_CONFIG]
      .flatMap((path) => config(path).mutate)
      .map((pattern) => sliceOf(pattern).path);
    expect(listed.filter(passesOn)).toEqual([]);
  });

  it("leaves out only the tests named here and those that see no mutated source", () => {
    const packageOf = (path) => path.split("/")[1];
    const { testFiles: patterns } = config(GENERAL_CONFIG);
    const general = MUTATION_PARTS.filter((part) => part.config === GENERAL_CONFIG);
    const omitted = general.map((part) => {
      const { mutate, testFiles } = partConfig(part);
      const mutated = new Set(mutate.map(packageOf));
      const unused = patterns.filter((pattern) => !testFiles.includes(pattern));
      // Tests of other packages load the build of a mutated one, and Stryker does not mutate that.
      const foreign = unused.filter((pattern) => !mutated.has(packageOf(pattern)));
      const texts = foreign
        .flatMap((pattern) => globSync(pattern))
        .map((path) => readFileSync(path, "utf8"));
      for (const name of mutated) {
        expect(JSON.stringify(config(`packages/${name}/package.json`).exports)).not.toContain(
          "/src/",
        );
        const imported = new RegExp(`\\.\\./${name}/src/[^"']+\\.[jt]s["']`, "u");
        expect(texts.filter((text) => imported.test(text))).toEqual([]);
      }
      return [part.id, unused.filter((pattern) => mutated.has(packageOf(pattern)))];
    });

    // The strict configuration lists its own tests, and each of its machines runs all of them.
    const strict = MUTATION_PARTS.filter((part) => part.config === DEBUG_LAUNCH_CONFIG);
    for (const part of strict) {
      expect(partConfig(part).testFiles).toEqual(config(DEBUG_LAUNCH_CONFIG).testFiles);
    }

    // Of its own package a part leaves out what only loads the mutated modules on the way to others.
    const server = "packages/keiko-server/src";
    const codingRuntime = `${server}/coding-runtime/**/!(*.functional).test.ts`;
    expect(Object.fromEntries(omitted)).toEqual({
      "gateway-1": [],
      "gateway-2": [],
      "stores-1": [],
      "stores-2": [],
      "stores-3": [
        codingRuntime,
        `${server}/editor/dap/**/*.test.ts`,
        `${server}/editor/lsp/lspFrameCodec.test.ts`,
        `${server}/editor/lsp/lspNodeAdapter.test.ts`,
      ],
      authority: [codingRuntime, `${server}/qualityIntelligence/**/*.test.ts`],
    });
  });

  it.each(parts)("changes nothing else for the part %s", (id, derived) => {
    const { config: path } = MUTATION_PARTS.find((part) => part.id === id);
    const { mutate, testFiles, jsonReporter } = derived;

    expect(derived).toEqual({ ...config(path), mutate, testFiles, jsonReporter });
    expect(jsonReporter).toEqual({ fileName: partReport(id) });
    expect(mutate.length).toBeGreaterThan(0);
    expect(testFiles.length).toBeGreaterThan(0);
  });

  it("bounds the hosted debug workers and keeps every debug source whole on one machine", () => {
    const strict = MUTATION_PARTS.filter((part) => part.config === DEBUG_LAUNCH_CONFIG);
    const configs = strict.map((part) => partConfig(part));
    const original = config(DEBUG_LAUNCH_CONFIG);
    expect(configs.flatMap(({ mutate }) => mutate).toSorted()).toEqual(original.mutate.toSorted());
    for (const settings of configs) {
      expect(settings.concurrency).toBe("50%");
      expect(settings.testFiles).toEqual(original.testFiles);
      const weight = (files) =>
        files.reduce((total, file) => total + readFileSync(file, "utf8").length, 0);
      expect(weight(settings.mutate) * 4).toBeLessThan(weight(original.mutate));
    }
  });

  it("deals the sources of an area to its machines by size", () => {
    const bytes = { a: 1, b: 9, c: 5, d: 5, e: 2 };
    const settings = JSON.stringify({ mutate: Object.keys(bytes), testFiles: [] });
    const text = (path) => (path === "x" ? settings : "-".repeat(bytes[path]));
    const mutated = (machine) =>
      partConfig({ id: "x", config: "x", machine, machines: 2 }, text).mutate;

    expect([mutated(0), mutated(1)]).toEqual([
      ["b", "e"],
      ["c", "d", "a"],
    ]);
  });

  it("cuts the only file of an area before the top-level statement nearest to an even share", () => {
    const file = ["one", "", "two {", "", "  a", "", "  b", "}", "", "three", "", "four"].join(
      "\n",
    );
    const settings = JSON.stringify({ mutate: ["f"], testFiles: [] });
    const mutated = (machine) =>
      partConfig({ id: "x", config: "x", machine, machines: 2 }, (path) =>
        path === "x" ? settings : file,
      ).mutate;

    expect([mutated(0), mutated(1)]).toEqual([["f:1-2"], ["f:3-12"]]);
  });

  it("has one machine in the workflow for every part", () => {
    const { jobs } = parse(readFileSync(".github/workflows/mutation-security.yml", "utf8"));

    expect(jobs.mutation.strategy).toEqual({
      "fail-fast": false,
      matrix: { part: MUTATION_PARTS.map(({ id }) => id) },
    });
  });
});

describe("security mutation suite runner", () => {
  let root;
  let error;
  /** The parts that lose their report. */
  let lost;
  let ratchet;

  /** What a source contains in this tree: two statements, so that it can be cut. */
  const textOf = (source) => `${source}\n\n${source}`;
  const reportOf = (sources) => ({
    schemaVersion: "1",
    files: Object.fromEntries(
      sources.map((source) => [source, { source: textOf(source), mutants: [{}] }]),
    ),
  });
  const spawn = vi.fn((_command, args) => {
    if (args[0] === "scripts/check-mutation-quality.mjs") return { status: ratchet(args) };
    const { jsonReporter, mutate } = JSON.parse(readFileSync(join(root, args[2]), "utf8"));
    const id = MUTATION_PARTS.find((part) => partReport(part.id) === jsonReporter.fileName).id;
    if (!lost.has(id)) writeReport(id, reportOf(mutate.map((pattern) => sliceOf(pattern).path)));
    // Red because of a score below the threshold, or killed: the runner must not care which.
    return { status: lost.has(id) ? null : 1 };
  });

  function writeReport(id, report) {
    const path = join(root, partReport(id));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(report));
  }

  const run = (...argv) => main(argv, { spawn, error, log: vi.fn(), root });
  const ratchets = () =>
    spawn.mock.calls.map(([, args]) => args).filter(([script]) => script.startsWith("scripts/"));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mutation-suite-"));
    for (const path of [GENERAL_CONFIG, DEBUG_LAUNCH_CONFIG]) {
      writeFileSync(join(root, path), readFileSync(path));
      for (const source of config(path).mutate) {
        mkdirSync(dirname(join(root, source)), { recursive: true });
        writeFileSync(join(root, source), textOf(source));
      }
    }
    error = vi.fn();
    lost = new Set();
    ratchet = () => 0;
    spawn.mockClear();
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("measures every part and judges each configuration as one report", () => {
    expect(run()).toBe(0);

    const joined = config(join(root, "reports/mutation/security/mutation-report.json"));
    const debugSources = config(DEBUG_LAUNCH_CONFIG).mutate;
    expect(Object.keys(joined.files).toSorted()).toEqual(
      config(GENERAL_CONFIG)
        .mutate.filter((source) => !debugSources.includes(source))
        .toSorted(),
    );
    expect(joined.schemaVersion).toBe("1");
    // The two slices of the adapter are one file again, with the mutants of both.
    const adapter = joined.files["packages/keiko-model-gateway/src/openai-adapter.ts"];
    expect(adapter.mutants).toHaveLength(2);
    const debug = config(join(root, "reports/mutation/debug-launch-security/mutation-report.json"));
    expect(Object.keys(debug.files).toSorted()).toEqual(debugSources.toSorted());
    expect(ratchets()).toEqual([
      ["scripts/check-mutation-quality.mjs"],
      [
        "scripts/check-mutation-quality.mjs",
        "--strict",
        "--report",
        "reports/mutation/debug-launch-security/mutation-report.json",
        "--minimum-score",
        "100",
        "--maximum-survived",
        "0",
        "--maximum-no-coverage",
        "0",
      ],
    ]);
  });

  it("asks both ratchets and names the red one", () => {
    ratchet = (args) => (args.includes("--strict") ? 0 : 1);

    expect(run()).toBe(1);

    expect(ratchets()).toHaveLength(2);
    expect(error).toHaveBeenCalledWith(
      "mutation-security: FAIL - general security mutation baseline ratchet",
    );
  });

  it("goes on after a part without a report, names it and judges nothing", () => {
    lost.add("stores-1");

    expect(run()).toBe(NOT_MEASURED);

    expect(existsSync(join(root, partReport("debug-launch-3")))).toBe(true);
    expect(ratchets()).toEqual([]);
    expect(error).toHaveBeenLastCalledWith(
      "mutation-security: NOT MEASURED - no current report from stores-1",
    );
  });

  it("does not take the report of an earlier run for this one", () => {
    writeReport("gateway-1", reportOf([]));
    lost.add("gateway-1");

    expect(run("--part", "gateway-1")).toBe(NOT_MEASURED);
    expect(run("--verdict")).toBe(NOT_MEASURED);
  });

  it("judges no report about a source that has changed since, or about none", () => {
    const [source] = config(DEBUG_LAUNCH_CONFIG).mutate;
    expect(run()).toBe(0);
    writeFileSync(join(root, source), "changed");
    expect(run("--verdict")).toBe(NOT_MEASURED);
    expect(error).toHaveBeenLastCalledWith(
      expect.stringMatching(/NOT MEASURED - no current report from debug-launch-\d$/u),
    );
    writeFileSync(join(root, source), textOf(source));
    expect(run("--verdict")).toBe(0);
    writeReport("stores-1", reportOf([]));
    expect(run("--verdict")).toBe(NOT_MEASURED);
  });

  it.each(["missing file", "empty mutant list", "wrong part"])(
    "blocks both ratchets on incomplete debug evidence (%s)",
    (gap) => {
      expect(run()).toBe(0);
      spawn.mockClear();
      const id = "debug-launch-3";
      const report = config(join(root, partReport(id)));
      const sources = Object.keys(report.files);
      expect(sources.length).toBeGreaterThan(1);
      if (gap === "missing file")
        report.files = Object.fromEntries(Object.entries(report.files).slice(1));
      if (gap === "empty mutant list") report.files[sources[0]].mutants = [];
      if (gap === "wrong part") writeReport("debug-launch-2", report);
      writeReport(id, report);
      expect(run("--verdict")).toBe(NOT_MEASURED);
      expect(ratchets()).toEqual([]);
    },
  );

  it("calls a part green that measured, whatever it found", () => {
    expect(run("--part", "authority")).toBe(0);
    expect(spawn).toHaveBeenCalledTimes(1);
    const [, args] = spawn.mock.calls[0];
    const derived = config(join(root, args[2]));
    const normal = partConfig(
      MUTATION_PARTS.find(({ id }) => id === "authority"),
      (path) => readFileSync(join(root, path), "utf8"),
    );
    expect(derived).toEqual({
      ...normal,
      plugins: [...normal.plugins, "./scripts/lib/security-mutation-load-reporter.mjs"],
      reporters: [...normal.reporters, "keiko-part-load"],
    });
  });

  it.each([[["--part"]], [["--part", "all"]], [["--verdict", "gateway"]], [["gateway"]]])(
    "refuses %j",
    (argv) => {
      expect(run(...argv)).toBe(2);
      expect(spawn).not.toHaveBeenCalled();
    },
  );
});
