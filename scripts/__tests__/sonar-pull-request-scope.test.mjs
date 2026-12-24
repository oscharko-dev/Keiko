import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  SCAN_SKIPPED_WITHOUT_CREDENTIAL,
  SCAN_SKIPPED_WITHOUT_FILES,
  decodeChangedPaths,
  executePullRequestScopeCli,
  filterLcovReport,
  pullRequestScannerArguments,
  readLcovReportPaths,
  runPullRequestScope,
} from "../sonar-pull-request-scope.mjs";
import { partitionSonarInclusions, sonarExclusionMatchers } from "../sonar-analysis-scope.mjs";

const root = resolve(import.meta.dirname, "..", "..");
const projectProperties = readFileSync(resolve(root, "sonar-project.properties"), "utf8");
const base = "a".repeat(40);
const head = `0123456789ab${"c".repeat(28)}`;
const id = "0123456789ab";

const lcovRecord = (source, hits = 1) =>
  ["TN:", `SF:${source}`, "FNF:0", `DA:1,${String(hits)}`, "LF:1", "end_of_record"].join("\n");

describe("decodeChangedPaths", () => {
  it("splits Git's NUL framing, removes duplicates and sorts", () => {
    expect(decodeChangedPaths(Buffer.from("src/b.ts\0src/a file.ts\0src/b.ts\0"))).toEqual([
      "src/a file.ts",
      "src/b.ts",
    ]);
    expect(decodeChangedPaths(Buffer.alloc(0))).toEqual([]);
  });

  it("keeps a newline inside one path instead of turning it into two inclusions", () => {
    expect(decodeChangedPaths(Buffer.from("src/a\nb.ts\0"))).toEqual(["src/a\nb.ts"]);
  });

  it("rejects bytes that are not UTF-8", () => {
    expect(() => decodeChangedPaths(Buffer.from([0x73, 0xff, 0x00]))).toThrow(
      "a changed path is not valid UTF-8",
    );
  });
});

describe("readLcovReportPaths", () => {
  it("reads the reports the project configuration names", () => {
    expect(readLcovReportPaths(projectProperties)).toEqual([
      "coverage/packages/lcov.info",
      "packages/keiko-ui/coverage/lcov.info",
      "coverage/scripts/lcov.info",
    ]);
  });

  it("fails when the property is missing or empty", () => {
    expect(() => readLcovReportPaths("sonar.sources=.\n")).toThrow("is not configured");
    expect(() => readLcovReportPaths("sonar.javascript.lcov.reportPaths= , \n")).toThrow(
      "is empty",
    );
  });
});

describe("filterLcovReport", () => {
  it("keeps exactly the records of analysed sources, byte for byte", () => {
    const kept = lcovRecord("src/kept.ts", 3);
    const report = `${lcovRecord("src/other.ts")}\n${kept}\n${lcovRecord("src/third.ts")}\n`;
    expect(filterLcovReport(report, new Set(["src/kept.ts"]))).toEqual({
      records: 3,
      text: `${kept}\n`,
    });
  });

  it("returns no text when no record is analysed or the report is empty", () => {
    expect(filterLcovReport(`${lcovRecord("src/other.ts")}\n`, new Set(["src/a.ts"]))).toEqual({
      records: 1,
      text: "",
    });
    expect(filterLcovReport("", new Set(["src/a.ts"]))).toEqual({ records: 0, text: "" });
  });

  it("reads CRLF reports and records without a test name", () => {
    const report = "SF:src/a.ts\r\nDA:1,1\r\nend_of_record\r\n";
    expect(filterLcovReport(report, new Set(["src/a.ts"]))).toEqual({
      records: 1,
      text: "SF:src/a.ts\nDA:1,1\nend_of_record\n",
    });
  });

  it("does not match a source by prefix or suffix", () => {
    const report = `${lcovRecord("src/a.ts.bak")}\n${lcovRecord("lib/src/a.ts")}\n`;
    expect(filterLcovReport(report, new Set(["src/a.ts"])).text).toBe("");
  });

  it("fails on a record without a source and on a report that ends inside a record", () => {
    expect(() => filterLcovReport("DA:1,1\nend_of_record\n", new Set())).toThrow(
      "an LCOV record names no source file",
    );
    expect(() => filterLcovReport("SF:src/a.ts\nDA:1,1\n", new Set())).toThrow(
      "an LCOV report ends inside a record",
    );
  });
});

describe("pullRequestScannerArguments", () => {
  it("names both inclusion sides, the reduced reports and the changed-file programs", () => {
    expect(
      pullRequestScannerArguments({
        id,
        lcovReports: ["/tmp/scope/lcov-0.info", "/tmp/scope/lcov-2.info"],
        partition: {
          excluded: [],
          sources: ["src/a file.ts", "src/b.ts"],
          tests: ["src/a.test.ts"],
        },
        tsconfigPaths: [".keiko/local-sonar-tsconfig-0123456789ab.json"],
      }),
    ).toEqual([
      "-Dsonar.inclusions=src/a file.ts,src/b.ts",
      "-Dsonar.test.inclusions=src/a.test.ts",
      "-Dsonar.javascript.lcov.reportPaths=/tmp/scope/lcov-0.info,/tmp/scope/lcov-2.info",
      "-Dsonar.typescript.tsconfigPaths=.keiko/local-sonar-tsconfig-0123456789ab.json",
    ]);
  });

  it("bounds an empty side with an excluded sentinel", () => {
    const scannerArguments = pullRequestScannerArguments({
      id,
      lcovReports: ["coverage/sonar-pull-request/lcov-none.info"],
      partition: { excluded: [], sources: [], tests: ["src/a.test.ts"] },
      tsconfigPaths: [],
    });
    expect(scannerArguments).toEqual([
      "-Dsonar.inclusions=.keiko/sonar-pull-request-empty-source-0123456789ab",
      "-Dsonar.test.inclusions=src/a.test.ts",
      "-Dsonar.javascript.lcov.reportPaths=coverage/sonar-pull-request/lcov-none.info",
    ]);
    // The sentinel is excluded by the project's own configuration, so it can never match a file.
    const sentinel = scannerArguments[0].slice("-Dsonar.inclusions=".length);
    expect(
      partitionSonarInclusions([sentinel], sonarExclusionMatchers(projectProperties)).excluded,
    ).toEqual([sentinel]);
    expect(
      pullRequestScannerArguments({
        id,
        lcovReports: ["coverage/sonar-pull-request/lcov-none.info"],
        partition: { excluded: [], sources: ["src/a.ts"], tests: [] },
        tsconfigPaths: [],
      })[1],
    ).toBe("-Dsonar.test.inclusions=.keiko/sonar-pull-request-empty-test-0123456789ab");
  });

  // Measured with the pinned scanner: an empty report property, like a report that does not exist,
  // makes the coverage sensor warn "No coverage information will be saved because all LCOV files
  // cannot be found", and the analysis-log check rejects every scanner warning.
  it("refuses an analysis that names no LCOV report", () => {
    expect(() =>
      pullRequestScannerArguments({
        id,
        lcovReports: [],
        partition: { excluded: [], sources: ["src/a.ts"], tests: [] },
        tsconfigPaths: [],
      }),
    ).toThrow("the pull-request analysis names no LCOV report");
  });

  it("fails closed when one argument exceeds the operating system's limit", () => {
    const sources = Array.from({ length: 4000 }, (_, index) => `src/${"x".repeat(30)}-${index}.ts`);
    expect(() =>
      pullRequestScannerArguments({
        id,
        lcovReports: ["coverage/sonar-pull-request/lcov-none.info"],
        partition: { excluded: [], sources, tests: [] },
        tsconfigPaths: [],
      }),
    ).toThrow("-Dsonar.inclusions exceeds 120000 bytes: the pull request changes too many files");
  });
});

describe("runPullRequestScope", () => {
  const temporary = [];
  afterEach(() => {
    for (const directory of temporary.splice(0))
      rmSync(directory, { force: true, recursive: true });
  });

  function harness(overrides = {}) {
    const directory = mkdtempSync(join(tmpdir(), "keiko-sonar-pr-scope-"));
    temporary.push(directory);
    const logs = [];
    const gitCalls = [];
    const programCalls = [];
    const reports = {
      "coverage/packages/lcov.info": `${lcovRecord("src/a.ts", 2)}\n${lcovRecord("src/unchanged.ts")}\n`,
      "packages/keiko-ui/coverage/lcov.info": `${lcovRecord("packages/keiko-ui/src/x.tsx")}\n`,
      "coverage/scripts/lcov.info": `${lcovRecord("scripts/tool.mjs")}\n`,
    };
    const checkout = join(directory, "checkout");
    const input = {
      base,
      directory: join(directory, "scope"),
      execute: (executable, argv, options) => {
        gitCalls.push({ argv, executable, options });
        return Buffer.from(overrides.diff ?? "src/a.ts\0src/a.test.ts\0scripts/tool.mjs\0");
      },
      githubOutput: join(directory, "github-output"),
      head,
      log: (line) => logs.push(line),
      read: (path) => {
        if (path === resolve(checkout, "sonar-project.properties")) return projectProperties;
        const report = Object.entries(reports).find(([name]) => path === resolve(checkout, name));
        if (report === undefined) throw new Error(`unexpected read of ${path}`);
        return overrides.reports?.[report[0]] ?? report[1];
      },
      root: checkout,
      tokenAvailable: true,
      writePrograms: (call) => {
        programCalls.push(call);
        return Promise.resolve([".keiko/local-sonar-tsconfig-0123456789ab.json"]);
      },
      ...overrides.input,
    };
    const read = (name) => readFileSync(join(directory, name), "utf8");
    return { checkout, directory, gitCalls, input, logs, programCalls, read };
  }

  it("writes the exact scope, the reduced reports and the step output", async () => {
    const run = harness();
    const outcome = await runPullRequestScope(run.input);

    expect(outcome).toEqual({ excluded: 0, scan: true, sources: 2, tests: 1 });
    expect(run.gitCalls).toHaveLength(1);
    expect(run.gitCalls[0].argv).toEqual([
      "diff",
      "-z",
      "--name-only",
      "--diff-filter=ACMR",
      `${base}...${head}`,
    ]);
    expect(run.gitCalls[0].options).toMatchObject({ cwd: run.checkout, encoding: "buffer" });
    expect(run.programCalls).toEqual([
      {
        changedPaths: ["scripts/tool.mjs", "src/a.test.ts", "src/a.ts"],
        checkoutId: id,
        repoRoot: run.checkout,
      },
    ]);
    // The reduced reports sit beside the merged ones, relative to the checkout like the configured
    // paths, in a directory the project's exclusions keep out of the index.
    expect(run.read("scope/scanner.args").split("\n")).toEqual([
      "-Dsonar.inclusions=scripts/tool.mjs,src/a.ts",
      "-Dsonar.test.inclusions=src/a.test.ts",
      "-Dsonar.javascript.lcov.reportPaths=coverage/sonar-pull-request/lcov-0.info," +
        "coverage/sonar-pull-request/lcov-2.info",
      "-Dsonar.typescript.tsconfigPaths=.keiko/local-sonar-tsconfig-0123456789ab.json",
      "",
    ]);
    expect(
      partitionSonarInclusions(
        ["coverage/sonar-pull-request/lcov-0.info"],
        sonarExclusionMatchers(projectProperties),
      ).excluded,
    ).toEqual(["coverage/sonar-pull-request/lcov-0.info"]);
    // Only the analysed source survives; the unchanged file's record would make the scanner warn.
    expect(run.read("checkout/coverage/sonar-pull-request/lcov-0.info")).toBe(
      `${lcovRecord("src/a.ts", 2)}\n`,
    );
    expect(run.read("checkout/coverage/sonar-pull-request/lcov-2.info")).toBe(
      `${lcovRecord("scripts/tool.mjs")}\n`,
    );
    expect(() => run.read("checkout/coverage/sonar-pull-request/lcov-1.info")).toThrow(/ENOENT/u);
    expect(() => run.read("checkout/coverage/sonar-pull-request/lcov-none.info")).toThrow(
      /ENOENT/u,
    );
    expect(run.read("github-output")).toBe("scan=true\n");
    expect(run.logs).toEqual([
      "sonar-pull-request-scope: PASS - 2 source and 1 test file(s) scoped; 0 changed file(s) " +
        "excluded in sonar-project.properties.",
    ]);
  });

  it("reads only selected LCOV inputs and still rejects a missing selected report", async () => {
    const source = "packages/keiko-editor/src/range.ts";
    const run = harness({
      diff: `${source}\0`,
      input: { selection: ["keiko-editor"] },
      reports: { "coverage/packages/lcov.info": `${lcovRecord(source)}\n` },
    });
    const read = run.input.read;
    const selectedReport = resolve(run.checkout, "coverage/packages/lcov.info");
    run.input.read = (path) => {
      if (path.endsWith("lcov.info") && path !== selectedReport) {
        throw new Error("Unselected LCOV read");
      }
      return read(path);
    };
    await expect(runPullRequestScope(run.input)).resolves.toMatchObject({ scan: true, sources: 1 });
    expect(run.read("scope/scanner.args")).toContain(
      "-Dsonar.javascript.lcov.reportPaths=coverage/sonar-pull-request/lcov-0.info",
    );
    run.input.selection = ["keiko-editor", "keiko-ui"];
    await expect(runPullRequestScope(run.input)).rejects.toThrow("Unselected LCOV read");
  });

  it("skips a Dependabot or fork pull request, which GitHub gives no credential", async () => {
    const run = harness({ input: { credentialExpected: false, tokenAvailable: false } });
    const outcome = await runPullRequestScope(run.input);

    expect(outcome).toEqual({ reason: SCAN_SKIPPED_WITHOUT_CREDENTIAL, scan: false });
    expect(run.gitCalls).toEqual([]);
    expect(run.programCalls).toEqual([]);
    expect(run.read("github-output")).toBe("scan=false\n");
    expect(() => run.read("scope/scanner.args")).toThrow(/ENOENT/u);
    expect(run.logs).toEqual([
      `sonar-pull-request-scope: SKIPPED - ${SCAN_SKIPPED_WITHOUT_CREDENTIAL}; the full analysis ` +
        "of dev remains.",
    ]);
  });

  // A removed or renamed secret must not switch the analysis off for every pull request.
  it.each([
    ["expected", { credentialExpected: true, tokenAvailable: false }],
    ["not stated", { tokenAvailable: false }],
    ["a flag that is not exactly true", { credentialExpected: true, tokenAvailable: "true" }],
  ])("fails when the credential is missing and %s", async (_label, input) => {
    const run = harness({ input });
    await expect(runPullRequestScope(run.input)).rejects.toThrow(
      "the SonarCloud credential is missing on a pull request of this repository",
    );
    expect(run.gitCalls).toEqual([]);
    expect(() => run.read("github-output")).toThrow(/ENOENT/u);
  });

  it("analyses a Dependabot-authored pull request when a credential is present", async () => {
    const run = harness({ input: { credentialExpected: false } });
    await expect(runPullRequestScope(run.input)).resolves.toMatchObject({ scan: true });
  });

  it("skips when every changed file is excluded from the analysis", async () => {
    const run = harness({ diff: "docs/design-system/evidence/1300/a.json\0" });
    const outcome = await runPullRequestScope(run.input);

    expect(outcome).toEqual({ reason: SCAN_SKIPPED_WITHOUT_FILES, scan: false });
    expect(run.programCalls).toEqual([]);
    expect(run.read("github-output")).toBe("scan=false\n");
    expect(() => run.read("scope/scanner.args")).toThrow(/ENOENT/u);
  });

  it("skips when the pull request changes nothing that still exists", async () => {
    const run = harness({ diff: "" });
    await expect(runPullRequestScope(run.input)).resolves.toEqual({
      reason: SCAN_SKIPPED_WITHOUT_FILES,
      scan: false,
    });
  });

  it.each([
    ["a comma", "src/a,b.ts\0"],
    ["a wildcard", "src/a*.ts\0"],
    ["a newline", "src/a\nb.ts\0"],
    ["a leading space", " src/a.ts\0"],
  ])("fails closed on a path with %s instead of widening the scan", async (_label, diff) => {
    const run = harness({ diff });
    await expect(runPullRequestScope(run.input)).rejects.toThrow(
      "a changed path cannot be represented as an exact Sonar inclusion",
    );
    expect(() => run.read("scope/scanner.args")).toThrow(/ENOENT/u);
    expect(() => run.read("github-output")).toThrow(/ENOENT/u);
  });

  it("fails on a malformed LCOV report before it writes a scope", async () => {
    const run = harness({
      reports: { "coverage/packages/lcov.info": "SF:src/a.ts\nDA:1,1\n" },
    });
    await expect(runPullRequestScope(run.input)).rejects.toThrow(
      "an LCOV report ends inside a record",
    );
    expect(() => run.read("scope/scanner.args")).toThrow(/ENOENT/u);
    expect(() => run.read("github-output")).toThrow(/ENOENT/u);
  });

  it("names an existing empty report when no changed source has a coverage record", async () => {
    const run = harness({ diff: "src/a.test.ts\0docs/guide.md\0" });
    await expect(runPullRequestScope(run.input)).resolves.toMatchObject({ scan: true });
    expect(run.read("scope/scanner.args").split("\n")).toContain(
      "-Dsonar.javascript.lcov.reportPaths=coverage/sonar-pull-request/lcov-none.info",
    );
    expect(run.read("checkout/coverage/sonar-pull-request/lcov-none.info")).toBe("");
  });

  it("reads no coverage report before coverage exists and names the empty one", async () => {
    const run = harness({ input: { withoutCoverage: true } });
    const read = run.input.read;
    run.input.read = (path) => {
      if (path.endsWith("lcov.info")) throw new Error("no coverage exists yet");
      return read(path);
    };

    await expect(runPullRequestScope(run.input)).resolves.toMatchObject({ scan: true });
    expect(run.read("scope/scanner.args").split("\n")).toContain(
      "-Dsonar.javascript.lcov.reportPaths=coverage/sonar-pull-request/lcov-none.info",
    );
    expect(run.read("checkout/coverage/sonar-pull-request/lcov-none.info")).toBe("");
  });

  it.each([
    ["an abbreviated base", { base: "abc1234" }],
    ["a missing head", { head: undefined }],
    ["an upper-case SHA", { head: "A".repeat(40) }],
  ])("requires full commit SHAs: %s", async (_label, input) => {
    const run = harness({ input });
    await expect(runPullRequestScope(run.input)).rejects.toThrow(
      "--base and --head must be full commit SHAs",
    );
    expect(run.gitCalls).toEqual([]);
  });

  it("requires a scope directory", async () => {
    await expect(runPullRequestScope({ ...harness().input, directory: undefined })).rejects.toThrow(
      "--directory is required",
    );
  });

  it("writes no step output outside GitHub Actions", async () => {
    const run = harness({ input: { githubOutput: undefined } });
    await expect(runPullRequestScope(run.input)).resolves.toMatchObject({ scan: true });
    expect(() => run.read("github-output")).toThrow(/ENOENT/u);
  });
});

// One run through the real Git executable and the real file system: the diff framing, the
// three-dot range and the files the scanner will read are not restated by a stub here.
describe("runPullRequestScope against a real repository", () => {
  const temporary = [];
  afterEach(() => {
    for (const directory of temporary.splice(0))
      rmSync(directory, { force: true, recursive: true });
  });

  // No ambient Git state: a GIT_DIR of an enclosing hook or a signing configuration must not
  // reach the scratch repository.
  const gitEnvironment = {
    GIT_AUTHOR_DATE: "2026-12-05T00:00:00Z",
    GIT_AUTHOR_EMAIL: "scope@example.invalid",
    GIT_AUTHOR_NAME: "scope",
    GIT_COMMITTER_DATE: "2026-12-05T00:00:00Z",
    GIT_COMMITTER_EMAIL: "scope@example.invalid",
    GIT_COMMITTER_NAME: "scope",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: process.env.PATH ?? "",
  };

  function scratchRepository() {
    const checkout = mkdtempSync(join(tmpdir(), "keiko-sonar-pr-scope-git-"));
    temporary.push(checkout);
    const git = (...argv) =>
      execFileSync("git", argv, { cwd: checkout, encoding: "utf8", env: gitEnvironment }).trim();
    const put = (path, text) => {
      mkdirSync(join(checkout, path, ".."), { recursive: true });
      writeFileSync(join(checkout, path), text);
    };
    git("init", "--quiet", "--initial-branch=dev");
    put("sonar-project.properties", projectProperties);
    put("src/unchanged.ts", "export const unchanged = 1;\n");
    put("src/removed.ts", "export const removed = 1;\n");
    git("add", "--all");
    git("commit", "--quiet", "--no-gpg-sign", "--message", "base");
    const baseSha = git("rev-parse", "HEAD");
    git("switch", "--quiet", "--create", "change");
    put("src/added file.ts", "export const added = 1;\n");
    put("src/added.test.ts", "export {};\n");
    put("docs/design-system/evidence/1300/note.json", "{}\n");
    put("src/unchanged.ts", "export const unchanged = 2;\n");
    rmSync(join(checkout, "src/removed.ts"));
    git("add", "--all");
    git("commit", "--quiet", "--no-gpg-sign", "--message", "change");
    return { baseSha, checkout, headSha: git("rev-parse", "HEAD"), put };
  }

  it("scopes the files the change added or modified and reduces the real reports", async () => {
    const repository = scratchRepository();
    repository.put(
      "coverage/packages/lcov.info",
      `${lcovRecord("src/unchanged.ts", 4)}\n${lcovRecord("src/removed.ts")}\n${lcovRecord("src/other.ts")}\n`,
    );
    repository.put(
      "packages/keiko-ui/coverage/lcov.info",
      `${lcovRecord("packages/keiko-ui/a.tsx")}\n`,
    );
    repository.put("coverage/scripts/lcov.info", "");
    const output = join(repository.checkout, "github-output");

    const outcome = await runPullRequestScope({
      base: repository.baseSha,
      directory: join(repository.checkout, "scope"),
      execute: (file, argv, options) =>
        execFileSync(file, argv, { ...options, env: gitEnvironment }),
      githubOutput: output,
      head: repository.headSha,
      log: () => undefined,
      root: repository.checkout,
      tokenAvailable: true,
      writePrograms: () => Promise.resolve([]),
    });

    expect(outcome).toEqual({ excluded: 1, scan: true, sources: 2, tests: 1 });
    expect(readFileSync(join(repository.checkout, "scope/scanner.args"), "utf8")).toBe(
      [
        "-Dsonar.inclusions=src/added file.ts,src/unchanged.ts",
        "-Dsonar.test.inclusions=src/added.test.ts",
        "-Dsonar.javascript.lcov.reportPaths=coverage/sonar-pull-request/lcov-0.info",
        "",
      ].join("\n"),
    );
    expect(
      readFileSync(join(repository.checkout, "coverage/sonar-pull-request/lcov-0.info"), "utf8"),
    ).toBe(`${lcovRecord("src/unchanged.ts", 4)}\n`);
    expect(readFileSync(output, "utf8")).toBe("scan=true\n");
  });
});

describe("executePullRequestScopeCli", () => {
  it("passes the options and the environment to the run", async () => {
    const calls = [];
    const exitCodes = [];
    await executePullRequestScopeCli({
      argv: ["--base", base, "--head", head, "--directory", "/tmp/scope"],
      env: {
        GITHUB_OUTPUT: "/tmp/output",
        SONAR_TOKEN_AVAILABLE: "true",
        SONAR_TOKEN_EXPECTED: "true",
      },
      run: (input) => {
        calls.push(input);
        return Promise.resolve();
      },
      setExitCode: (value) => exitCodes.push(value),
    });
    expect(calls).toEqual([
      {
        base,
        credentialExpected: true,
        directory: "/tmp/scope",
        githubOutput: "/tmp/output",
        head,
        selection: null,
        tokenAvailable: true,
        withoutCoverage: false,
      },
    ]);
    expect(exitCodes).toEqual([]);
  });

  it("reads --without-coverage from its arguments", async () => {
    const calls = [];
    await executePullRequestScopeCli({
      argv: ["--without-coverage"],
      env: {},
      run: (input) => {
        calls.push(input.withoutCoverage);
        return Promise.resolve();
      },
    });
    expect(calls).toEqual([true]);
  });

  it.each([
    ["false", false],
    ["", false],
    [undefined, false],
    ["TRUE", false],
  ])("reads SONAR_TOKEN_AVAILABLE=%s as %s", async (value, expected) => {
    const calls = [];
    await executePullRequestScopeCli({
      argv: [],
      env: value === undefined ? {} : { SONAR_TOKEN_AVAILABLE: value },
      run: (input) => {
        calls.push(input.tokenAvailable);
        return Promise.resolve();
      },
    });
    expect(calls).toEqual([expected]);
  });

  // Only the exact word "false" lifts the expectation, so a typo or an unset variable fails closed.
  it.each([
    ["false", false],
    ["true", true],
    ["", true],
    [undefined, true],
    ["FALSE", true],
  ])("reads SONAR_TOKEN_EXPECTED=%s as %s", async (value, expected) => {
    const calls = [];
    await executePullRequestScopeCli({
      argv: [],
      env: value === undefined ? {} : { SONAR_TOKEN_EXPECTED: value },
      run: (input) => {
        calls.push(input.credentialExpected);
        return Promise.resolve();
      },
    });
    expect(calls).toEqual([expected]);
  });

  it("reports a failure with exit code 1 and the reason", async () => {
    const errors = [];
    const exitCodes = [];
    await executePullRequestScopeCli({
      argv: ["--base", "short"],
      env: { SONAR_TOKEN_AVAILABLE: "true" },
      error: (line) => errors.push(line),
      setExitCode: (value) => exitCodes.push(value),
    });
    expect(errors).toEqual([
      "sonar-pull-request-scope: FAIL - --base and --head must be full commit SHAs",
    ]);
    expect(exitCodes).toEqual([1]);
  });

  it("reports a thrown non-error value", async () => {
    const errors = [];
    await executePullRequestScopeCli({
      argv: [],
      env: {},
      error: (line) => errors.push(line),
      run: () => Promise.reject("plain"),
      setExitCode: () => undefined,
    });
    expect(errors).toEqual(["sonar-pull-request-scope: FAIL - plain"]);
  });
});
