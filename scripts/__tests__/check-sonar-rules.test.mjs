import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ESLint } from "eslint";
import sonarjs from "eslint-plugin-sonarjs";
import { describe, expect, it, vi } from "vitest";

import {
  analysedBySonar,
  changedLintableFiles,
  createEngine,
  evaluate,
  existsInTree,
  groupLintFiles,
  ignoredBySonarProperties,
  isUiTypeScriptFile,
  lintChangedFiles,
  lintGroupInChild,
  lintGroupOf,
  needsLargerHeap,
  profileRules,
  QUALITY_PROFILE,
  rerunWithLargerHeap,
  serialiseResults,
  SONAR_RULES_GROUP_ENV,
  SONAR_RULES_GROUP_MAX_FILES,
  SONAR_RULES_HEAP_RERUN_ENV,
  shouldRerunWithLargerHeap,
  resolveBaseRef,
  resolveScope,
  SONAR_RULES_SCOPES,
  RULE_ENGINE_FILES,
  ruleEngineChanged,
  ruleEngineVersions,
  SONAR_RULES_HEAP_MB,
  sonarIssueIgnores,
  sonarLanguageOf,
  sonarRuleKey,
  summarise,
  TEST_FILE_RULE,
  testFileRules,
} from "../check-sonar-rules.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("needsLargerHeap (#4562)", () => {
  const mib = 1024 * 1024;

  it("re-runs under Node's default 4 GB heap, which the two programs exhaust", () => {
    expect(needsLargerHeap(4144 * mib)).toBe(true);
  });

  it("runs in place once the heap is raised to the script's own size", () => {
    expect(needsLargerHeap(SONAR_RULES_HEAP_MB * mib + 48 * mib)).toBe(false);
    expect(needsLargerHeap(12288 * mib)).toBe(false);
  });
});

describe("resolveBaseRef", () => {
  it("prefers an explicit --base argument", () => {
    expect(resolveBaseRef(["--base=feat/x"], {})).toBe("feat/x");
  });

  it("falls back to the environment, then to origin/dev", () => {
    expect(resolveBaseRef([], { KEIKO_NEW_CODE_BASE_REF: "origin/main" })).toBe("origin/main");
    expect(resolveBaseRef([], {})).toBe("origin/dev");
  });
});

describe("changedLintableFiles", () => {
  const all = () => true;

  it("keeps source files the rule engine can parse", () => {
    const names = ["src/a.ts", "src/b.tsx", "scripts/c.mjs", "src/d.js"].join("\n");
    expect(changedLintableFiles(names, all)).toEqual([
      "src/a.ts",
      "src/b.tsx",
      "scripts/c.mjs",
      "src/d.js",
    ]);
  });

  it("drops non-source paths SonarCloud does not analyse as code", () => {
    const names = ["README.md", "package-lock.json", "docs/adr/ADR-0156.md", ".github/ci.yml"];
    expect(changedLintableFiles(names.join("\n"), all)).toEqual([]);
  });

  // Sonar puts tests in its test scope, not its main scope, so a main rule violation there does not
  // move the ratings the quality gate blocks on. A file named as a test still reaches the engine,
  // which checks it with the test-file rules only (#4667).
  it("drops test-scope files except those named as tests", () => {
    const names = [
      "src/a.test.ts",
      "scripts/__tests__/b.spec.mjs",
      "scripts/__tests__/helper.mjs",
      "src/test-support/fixture.ts",
      "src/keep.ts",
    ].join("\n");
    expect(changedLintableFiles(names, all)).toEqual([
      "src/a.test.ts",
      "scripts/__tests__/b.spec.mjs",
      "src/keep.ts",
    ]);
  });

  // A file the diff deleted still appears in --name-only; linting it would crash the run.
  it("drops a path that no longer exists in the tree", () => {
    expect(
      changedLintableFiles("src/gone.ts\nsrc/here.ts", (path) => path === "src/here.ts"),
    ).toEqual(["src/here.ts"]);
  });

  it("tolerates an empty diff and blank lines", () => {
    expect(changedLintableFiles("\n\n  \n", all)).toEqual([]);
  });
});

describe("summarise", () => {
  const result = (messages, source = "\n".repeat(20)) => ({
    filePath: "/outside-the-repository/src/a.ts",
    messages,
    source,
  });

  it("keeps only SonarCloud rule findings", () => {
    const findings = summarise([
      result([
        { line: 3, message: "cognitive complexity", ruleId: "sonarjs/cognitive-complexity" },
        { line: 4, message: "unused", ruleId: "@typescript-eslint/no-unused-vars" },
        { line: 5, message: "parse error", ruleId: null },
      ]),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0].rule).toBe("sonarjs/cognitive-complexity");
    expect(findings[0].line).toBe(3);
  });

  it("returns nothing for a clean result", () => {
    expect(summarise([result([])])).toEqual([]);
  });

  it("carries the message through so the operator can act without opening SonarCloud", () => {
    const findings = summarise([
      result([{ line: 9, message: "super-linear runtime", ruleId: "sonarjs/super-linear-regex" }]),
    ]);
    expect(findings[0].message).toBe("super-linear runtime");
  });

  // SonarCloud raises nothing on a line carrying NOSONAR, so neither may the gate (#4525).
  it("drops a finding on a NOSONAR line and keeps one on the next line", () => {
    const source = ["const a = 1;", "x = 1; // NOSONAR typescript:S1874 -- reason", "y = 2;"];
    const findings = summarise([
      result(
        [
          { line: 2, message: "deprecated", ruleId: "sonarjs/deprecation" },
          { line: 3, message: "deprecated", ruleId: "sonarjs/deprecation" },
        ],
        source.join("\n"),
      ),
    ]);
    expect(findings.map((finding) => finding.line)).toEqual([3]);
  });

  // SonarCloud suppresses only a line that carries a NOSONAR comment; the word in a string literal
  // or a template suppresses nothing.
  it("keeps a finding whose line holds NOSONAR only inside a string", () => {
    const source = [
      'legacy(); const label = "NOSONAR";',
      "const text = `NOSONAR ${label}`;",
      "/* NOSONAR",
      "   spans lines */ legacy();",
      "legacy(); // NOSONAR",
    ];
    const findings = summarise([
      result(
        [1, 2, 3, 4, 5].map((line) => ({ line, message: "m", ruleId: "sonarjs/x" })),
        source.join("\n"),
      ),
    ]);
    expect(findings.map((finding) => finding.line)).toEqual([1, 2, 4]);
  });

  it("reads the file when the engine omitted its source", () => {
    const reads = [];
    const findings = summarise(
      [
        {
          filePath: "/outside-the-repository/src/a.ts",
          messages: [{ line: 1, message: "m", ruleId: "sonarjs/x" }],
        },
      ],
      (path) => {
        reads.push(path);
        return "f(); // NOSONAR";
      },
    );
    expect(reads).toEqual(["/outside-the-repository/src/a.ts"]);
    expect(findings).toEqual([]);
  });

  // A file the engine could not parse was never analysed; a silent pass would hide all of it.
  it("fails a file the engine could not parse, even on a NOSONAR line", () => {
    const findings = summarise([
      result(
        [{ fatal: true, line: 1, message: "Parsing error: not found", ruleId: null }],
        "// NOSONAR",
      ),
    ]);
    expect(findings).toEqual([
      {
        line: 1,
        message: "Parsing error: not found",
        path: "/outside-the-repository/src/a.ts",
        rule: "parse-error",
      },
    ]);
  });
});

describe("the SonarCloud quality profile (#4525)", () => {
  it("reads a rule's SonarCloud key from its documentation link", () => {
    expect(sonarRuleKey(sonarjs.rules["no-redundant-optional"])).toBe("S4782");
    expect(sonarRuleKey({ meta: { docs: { url: "https://example.test/no-key" } } })).toBe(
      undefined,
    );
    expect(sonarRuleKey(undefined)).toBe(undefined);
  });

  it("keeps only the recommended rules the profile activates for the language", () => {
    const typescript = profileRules("typescript");
    // Active in SonarCloud's TypeScript profile.
    expect(typescript["sonarjs/no-redundant-optional"]).toBeDefined();
    expect(typescript["sonarjs/deprecation"]).toBeDefined();
    // Recommended by the plugin, inactive in SonarCloud's TypeScript profile.
    for (const inactive of ["no-unused-vars", "function-return-type", "different-types-comparison"])
      expect(typescript[`sonarjs/${inactive}`], inactive).toBeUndefined();
    expect(profileRules("javascript")["sonarjs/no-unused-vars"]).toBeDefined();
  });

  it("drops a recommended rule that is off, has no key, or is outside the profile", () => {
    const plugin = {
      configs: {
        recommended: {
          rules: { "sonarjs/a": "error", "sonarjs/b": "off", "sonarjs/c": 0, "sonarjs/d": "error" },
        },
      },
      rules: {
        a: { meta: { docs: { url: "https://rules.test/S1/javascript" } } },
        b: { meta: { docs: { url: "https://rules.test/S1/javascript" } } },
        c: { meta: { docs: { url: "https://rules.test/S1/javascript" } } },
        d: { meta: { docs: { url: "https://rules.test/S2/javascript" } } },
      },
    };
    expect(profileRules("typescript", plugin, { typescript: ["S1"] })).toEqual({
      "sonarjs/a": "error",
    });
  });

  it("records the profile it was taken from and both languages", () => {
    expect(QUALITY_PROFILE.profile).toBe("Sonar way comprehensive");
    expect(QUALITY_PROFILE.typescript).toContain("S4782");
    expect(QUALITY_PROFILE.javascript.length).toBeGreaterThan(100);
  });

  it("gives type information to UI TypeScript files only", () => {
    expect(isUiTypeScriptFile(resolve(repoRoot, "packages/keiko-ui/src/a.tsx"))).toBe(true);
    expect(isUiTypeScriptFile(resolve(repoRoot, "packages/keiko-ui/src/a.ts"))).toBe(true);
    expect(isUiTypeScriptFile(resolve(repoRoot, "packages/keiko-ui/next.config.mjs"))).toBe(false);
    expect(isUiTypeScriptFile(resolve(repoRoot, "packages/keiko-uix/src/a.ts"))).toBe(false);
    expect(isUiTypeScriptFile(resolve(repoRoot, "packages/keiko-cli/src/a.ts"))).toBe(false);
  });
});

describe("evaluate", () => {
  const run = (args) => (args[0] === "merge-base" ? "base\n" : "scripts/x.mjs\n");
  const anyFile = () => true;
  const neverLint = () => {
    throw new Error("the rule engine must never load for this input");
  };

  it("fails, with the fetch hint, when the base ref cannot be resolved", async () => {
    const verdict = await evaluate({
      exists: anyFile,
      lint: neverLint,
      run: () => {
        throw new Error("fatal: Not a valid object name");
      },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.failures[0]).toContain('cannot resolve "origin/dev"');
    expect(verdict.failures[0]).toContain("--base=");
  });

  it("passes without loading the rule engine when the diff holds no lintable source", async () => {
    const verdict = await evaluate({
      exists: anyFile,
      lint: neverLint,
      run: (args) => (args[0] === "merge-base" ? "base\n" : "README.md\ndocs/adr/x.md\n"),
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.summary).toContain("no changed source files");
  });

  it("passes and counts the files when the rules find nothing", async () => {
    const verdict = await evaluate({
      exists: anyFile,
      lint: async () => [{ filePath: "scripts/x.mjs", messages: [] }],
      run,
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.failures).toEqual([]);
    expect(verdict.summary).toContain("1 changed file(s)");
  });

  it("fails with one line per finding and a closing count", async () => {
    const verdict = await evaluate({
      exists: anyFile,
      lint: async () => [
        {
          filePath: "scripts/x.mjs",
          messages: [{ line: 3, message: "too complex", ruleId: "sonarjs/cognitive-complexity" }],
          source: "a\nb\nc\n",
        },
      ],
      run,
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.summary).toBeUndefined();
    expect(verdict.failures[0]).toContain("scripts/x.mjs:3 sonarjs/cognitive-complexity");
    expect(verdict.failures[1]).toContain("1 violation(s)");
  });

  // #4667: the diff filter used to drop every test, so a changed test file without a test passed
  // without ever reaching the test-file rule.
  it("fails a changed test file that holds no test", async () => {
    const path = "scripts/__tests__/probe.test.mjs";
    const verdict = await evaluate({
      exists: anyFile,
      lint: (files) => {
        expect(files).toEqual([path]);
        return createEngine().lintText("export const value = 1;\n", {
          filePath: resolve(repoRoot, path),
        });
      },
      run: (args) => (args[0] === "merge-base" ? "base\n" : `${path}\n`),
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.failures[0]).toContain(TEST_FILE_RULE);
  }, 120_000);

  it("honours an explicit --base over the environment", async () => {
    const seen = [];
    await evaluate({
      argv: ["--base=feat/x"],
      env: { KEIKO_NEW_CODE_BASE_REF: "origin/main" },
      exists: anyFile,
      lint: neverLint,
      run: (args) => {
        seen.push(args.join(" "));
        return args[0] === "merge-base" ? "base\n" : "";
      },
    });
    expect(seen[0]).toBe("merge-base feat/x HEAD");
  });
});

// #4667: a rule engine change reported findings only in the next pull request that touched an old
// file, after the change had reached `dev`; it is checked against the whole tree instead.
describe("a rule engine change", () => {
  const lock = (versions) =>
    JSON.stringify({
      packages: Object.fromEntries(
        Object.entries(versions).map(([name, version]) => [`node_modules/${name}`, { version }]),
      ),
    });
  const engine = {
    eslint: "9.0.0",
    "eslint-plugin-sonarjs": "4.2.2",
    "typescript-eslint": "8.0.0",
  };
  const readLocks = (before, after) => (ref) => (ref === "HEAD" ? lock(after) : lock(before));

  it("reads each engine package's locked version, and null for one that is not locked", () => {
    expect(ruleEngineVersions(lock({ "eslint-plugin-sonarjs": "4.2.3" }))).toEqual([
      null,
      "4.2.3",
      null,
    ]);
  });

  it("is a change when the diff touches an engine file", () => {
    for (const file of RULE_ENGINE_FILES) {
      expect(
        ruleEngineChanged(
          `src/a.ts\n${file}\n`,
          () => {
            throw new Error("no lockfile read for an engine file");
          },
          "base",
        ),
      ).toBe(true);
    }
  });

  it("is a change when the lockfile moves an engine package to another version", () => {
    const after = { ...engine, "eslint-plugin-sonarjs": "4.2.3" };
    expect(ruleEngineChanged("package-lock.json\n", readLocks(engine, after), "base")).toBe(true);
  });

  it("is no change when the lockfile moves only other packages", () => {
    expect(ruleEngineChanged("package-lock.json\n", readLocks(engine, engine), "base")).toBe(false);
  });

  it("is no change, without reading the lockfile, when the diff leaves it alone", () => {
    const readAt = () => {
      throw new Error("the lockfile must not be read");
    };
    expect(ruleEngineChanged("src/a.ts\nREADME.md\n", readAt, "base")).toBe(false);
  });

  it("checks every source file in HEAD and says so when the engine changed", async () => {
    const seen = [];
    const verdict = await evaluate({
      exists: () => {
        throw new Error("a tracked file needs no existence check");
      },
      lint: async (files) => {
        seen.push(...files);
        return files.map((filePath) => ({ filePath, messages: [] }));
      },
      run: (args) => {
        if (args[0] === "merge-base") return "base\n";
        if (args[0] === "ls-tree") return "src/untouched.ts\nscripts/x.mjs\nREADME.md\n";
        return "scripts/sonar-quality-profile.json\n";
      },
    });
    expect(seen).toEqual(["src/untouched.ts", "scripts/x.mjs"]);
    expect(verdict.ok).toBe(true);
    expect(verdict.summary).toContain("the rule engine changed, so all 2 source file(s)");
  });

  it("names a finding in untouched code as this change's to repair", async () => {
    const verdict = await evaluate({
      exists: () => true,
      lint: async () => [
        {
          filePath: "src/untouched.ts",
          messages: [{ line: 2, message: "redundant", ruleId: "sonarjs/no-redundant-optional" }],
          source: "a\nb\n",
        },
      ],
      run: (args) => {
        if (args[0] === "merge-base") return "base\n";
        if (args[0] === "ls-tree") return "src/untouched.ts\n";
        return "scripts/check-sonar-rules.mjs\n";
      },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.failures[0]).toContain("src/untouched.ts:2 sonarjs/no-redundant-optional");
    expect(verdict.failures[1]).toContain("repair them in this change");
  });
});

describe("the scope a run answers for (#4667)", () => {
  // Core quality checks the diff. The separate sonar-rules-engine job checks all sources
  // after an engine change. Repository lint runs its own shards.
  const engineChange = (args) => {
    if (args[0] === "merge-base") return "base\n";
    if (args[0] === "ls-tree") return "src/untouched.ts\nsrc/changed.ts\n";
    return "src/changed.ts\nscripts/sonar-quality-profile.json\n";
  };
  const plainChange = (args) => {
    if (args[0] === "merge-base") return "base\n";
    if (args[0] === "ls-tree") throw new Error("the tree must not be listed");
    return "src/changed.ts\n";
  };
  const recordingLint = (seen) => async (files) => {
    seen.push(...files);
    return files.map((filePath) => ({ filePath, messages: [] }));
  };

  it("reads full by default, each named scope, and nothing for an unknown name", () => {
    expect(resolveScope([])).toBe("full");
    for (const scope of SONAR_RULES_SCOPES) expect(resolveScope([`--scope=${scope}`])).toBe(scope);
    expect(resolveScope(["--scope=tree"])).toBeUndefined();
  });

  it("fails closed on an unknown scope before it reads the diff", async () => {
    const verdict = await evaluate({
      argv: ["--scope=tree"],
      run: () => {
        throw new Error("git must not run");
      },
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.failures[0]).toContain("unknown scope");
  });

  it("keeps the changed scope to the diff even when the rule engine changed", async () => {
    const seen = [];
    const verdict = await evaluate({
      argv: ["--scope=changed"],
      exists: () => true,
      lint: recordingLint(seen),
      run: (args) => {
        if (args[0] === "show") throw new Error("the lockfile must not be read");
        return engineChange(args);
      },
    });
    expect(seen).toEqual(["src/changed.ts"]);
    expect(verdict.summary).toContain("1 changed file(s)");
  });

  it("checks every source file in the engine scope when the rule engine changed", async () => {
    const seen = [];
    const verdict = await evaluate({
      argv: ["--scope=engine"],
      exists: () => true,
      lint: recordingLint(seen),
      run: engineChange,
    });
    expect(seen).toEqual(["src/untouched.ts", "src/changed.ts"]);
    expect(verdict.summary).toContain("the rule engine changed, so all 2 source file(s)");
  });

  it.each(["engine", "full"])(
    "reports a changed engine when filters leave no files in %s",
    async (scope) => {
      const seen = [];
      const verdict = await evaluate({
        argv: [`--scope=${scope}`],
        exists: () => true,
        analysed: () => false,
        lint: recordingLint(seen),
        run: engineChange,
      });
      expect(seen).toEqual([]);
      expect(verdict.ok).toBe(true);
      expect(verdict.summary).toContain("the rule engine changed");
      expect(verdict.summary).toContain("no source files");
    },
  );

  it("lints nothing in the engine scope while the rule engine stands", async () => {
    const verdict = await evaluate({
      argv: ["--scope=engine"],
      exists: () => true,
      lint: async () => {
        throw new Error("nothing may be linted");
      },
      run: plainChange,
    });
    expect(verdict.ok).toBe(true);
    expect(verdict.summary).toContain("the rule engine did not change");
  });
});

// Real-git checks in the documentation-only entry point's style: HEAD's own tree is deterministic.
describe("existsInTree", () => {
  it("sees a file HEAD tracks", () => {
    expect(existsInTree("scripts/check-sonar-rules.mjs")).toBe(true);
  });

  it("rejects a path HEAD does not track", () => {
    expect(existsInTree("scripts/keiko-no-such-file.mjs")).toBe(false);
  });
});

// #4667: the whole-tree run reported findings SonarCloud never raises, because the gate did not read
// the project file SonarCloud reads: an issue it ignores there, and a file it excludes.
describe("sonar-project.properties", () => {
  const properties = [
    "sonar.exclusions=docs/**,**/*.test.*",
    "sonar.test.exclusions=scripts/__tests__/excluded.test.mjs",
    "sonar.issue.ignore.multicriteria=fingerprint,anyrule",
    "sonar.issue.ignore.multicriteria.fingerprint.ruleKey=typescript:S4790",
    "sonar.issue.ignore.multicriteria.fingerprint.resourceKey=packages/a/src/fingerprint.ts",
    "sonar.issue.ignore.multicriteria.anyrule.ruleKey=javascript:*",
    "sonar.issue.ignore.multicriteria.anyrule.resourceKey=design-system/**",
  ].join("\n");
  const ignores = sonarIssueIgnores(properties);
  const finding = (rule, path) => ({ line: 1, message: "m", path, rule });

  it("drops exactly the findings an ignore entry names, by Sonar key, language and file", () => {
    expect(
      ignoredBySonarProperties(
        finding("sonarjs/hashing", "packages/a/src/fingerprint.ts"),
        ignores,
      ),
    ).toBe(true);
    expect(
      ignoredBySonarProperties(finding("sonarjs/hashing", "packages/a/src/other.ts"), ignores),
    ).toBe(false);
    // The same rule in JavaScript is a different Sonar key.
    expect(
      ignoredBySonarProperties(
        finding("sonarjs/hashing", "packages/a/src/fingerprint.js"),
        ignores,
      ),
    ).toBe(false);
    expect(
      ignoredBySonarProperties(finding("sonarjs/no-control-regex", "design-system/x.js"), ignores),
    ).toBe(true);
    // A file the engine could not parse was not analysed; no ignore hides it.
    expect(ignoredBySonarProperties(finding("parse-error", "design-system/x.js"), ignores)).toBe(
      false,
    );
  });

  it("refuses an ignore entry that names no rule or no file", () => {
    expect(() =>
      sonarIssueIgnores(
        "sonar.issue.ignore.multicriteria=half\nsonar.issue.ignore.multicriteria.half.ruleKey=typescript:S1",
      ),
    ).toThrow('"half" names no ruleKey or no resourceKey');
    expect(sonarIssueIgnores("")).toEqual([]);
  });

  it("analyses a file only where SonarCloud does, by its main or its test exclusions", () => {
    const exclusions = {
      sources: [(path) => path.startsWith("docs/")],
      tests: [(path) => path === "scripts/__tests__/excluded.test.mjs"],
    };
    expect(analysedBySonar("packages/a/src/x.ts", exclusions)).toBe(true);
    expect(analysedBySonar("docs/x.mjs", exclusions)).toBe(false);
    expect(analysedBySonar("scripts/__tests__/excluded.test.mjs", exclusions)).toBe(false);
    expect(analysedBySonar("scripts/__tests__/kept.test.mjs", exclusions)).toBe(true);
  });

  it("names the language Sonar analyses a file in", () => {
    expect(
      ["a.ts", "a.tsx", "a.mts", "a.cts", "a.js", "a.jsx", "a.mjs"].map(sonarLanguageOf),
    ).toEqual([
      "typescript",
      "typescript",
      "typescript",
      "typescript",
      "javascript",
      "javascript",
      "javascript",
    ]);
  });

  it("reads the repository's own file: the ignores it declares and the exclusions it names", () => {
    expect(sonarIssueIgnores().length).toBeGreaterThan(0);
    expect(
      ignoredBySonarProperties(
        finding("sonarjs/redundant-type-aliases", "packages/keiko-contracts/src/harness.ts"),
      ),
    ).toBe(true);
    expect(analysedBySonar("docs/design-system/evidence/3405/probe.mjs")).toBe(false);
  });

  it("leaves an excluded file unlinted and an ignored finding unreported", async () => {
    const linted = [];
    const verdict = await evaluate({
      exists: () => true,
      run: (args) =>
        args[0] === "merge-base" ? "base\n" : "packages/a/src/kept.ts\ndocs/excluded.mjs\n",
      analysed: (path) => !path.startsWith("docs/"),
      ignored: (entry) => entry.rule === "sonarjs/hashing",
      lint: (files) => {
        linted.push(...files);
        return Promise.resolve([
          {
            filePath: resolve(repoRoot, "packages/a/src/kept.ts"),
            messages: [{ line: 3, message: "weak hash", ruleId: "sonarjs/hashing" }],
            source: "export const a = 1;\n",
          },
        ]);
      },
    });
    expect(linted).toEqual(["packages/a/src/kept.ts"]);
    expect(verdict.ok).toBe(true);
  });
});

describe("createEngine", () => {
  it("builds the engine the entry point lints with", () => {
    expect(createEngine()).toBeInstanceOf(ESLint);
  });

  // #4667: no tsconfig includes the design-system icon specification, so the project service failed
  // it as unparseable; SonarCloud analyses it as JavaScript.
  it("parses a JSX file that no tsconfig includes, and still applies the rules to it", async () => {
    const path = resolve(repoRoot, "design-system/probe-icon.jsx");
    const parsed = await createEngine().lintText("export const icon = () => <svg />;\n", {
      filePath: path,
    });
    expect(parsed[0]?.messages.filter((message) => message.fatal === true)).toEqual([]);
    const reported = summarise(
      await createEngine().lintText("export const pattern = /[\\u0000\\n]/;\n", { filePath: path }),
      () => "",
    );
    expect(reported.map((entry) => entry.rule)).toEqual(["sonarjs/no-control-regex"]);
  });

  // #4667: eslint-plugin-sonarjs 4.2.3 switched S2187 off in `recommended`, which silently dropped
  // it from this gate while SonarCloud's profile still activates it for test sources.
  it("reports a test file without a test, and only a test file", async () => {
    const lint = async (name, code) =>
      summarise(await createEngine().lintText(code, { filePath: resolve(repoRoot, name) })).map(
        (finding) => finding.rule,
      );
    const empty = "export const value = 1;\n";
    expect(await lint("scripts/__tests__/probe.test.mjs", empty)).toEqual([
      "sonarjs/no-empty-test-file",
    ]);
    expect(await lint("scripts/__tests__/probe.spec.mjs", empty)).toEqual([
      "sonarjs/no-empty-test-file",
    ]);
    expect(
      await lint(
        "scripts/__tests__/probe.test.mjs",
        'it("runs", () => { expect(compute()).toBe(2); });\n',
      ),
    ).toEqual([]);
    expect(await lint("scripts/probe.mjs", empty)).toEqual([]);
    // A main-profile rule (S1481, an unused local) stays out of a test file, as in SonarCloud.
    const unusedLocal = 'it("runs", () => { const unused = 1; expect(2).toBe(2); });\n';
    expect(await lint("scripts/__tests__/probe.test.mjs", unusedLocal)).toEqual([]);
    expect(await lint("scripts/probe.mjs", "export function f() { const unused = 1; }\n")).toEqual([
      "sonarjs/no-unused-vars",
    ]);
  }, 120_000);

  it("scopes the rule to test files and the profile's languages", () => {
    expect(testFileRules("typescript")).toEqual({ [TEST_FILE_RULE]: "error" });
    expect(testFileRules("javascript")).toEqual({ [TEST_FILE_RULE]: "error" });
    expect(testFileRules("typescript", sonarjs, { typescript: [] })).toEqual({});
  });

  it("fails closed when the plugin no longer ships the test-file rule", () => {
    expect(() => testFileRules("typescript", { rules: {} })).toThrow(/is not shipped/u);
  });

  // #4525: the UI's own ESLint config is untyped, so S4782 could not see exactOptionalPropertyTypes
  // and reported every `?: T | undefined`, and the plugin's recommended set added rules SonarCloud's
  // profile leaves inactive. A UI file must report what SonarCloud reports, and nothing else.
  it("reports in a UI file what SonarCloud reports, and nothing it would not", async () => {
    // Keep the real typed UI project without exposing a temporary source file to other scanners.
    const path = resolve(repoRoot, "packages/keiko-ui/src/lib/client-diagnostics.ts");
    const unchangedSource = readFileSync(path, "utf8");
    const code = [
      "export interface Probe {",
      "  readonly label?: string | undefined;",
      "}",
      "",
      "export function probe(flag: boolean): number {",
      "  const unused = 1;",
      "  if (flag) {",
      "    return 1;",
      "  } else {",
      "    return 1;",
      "  }",
      "}",
      "",
    ].join("\n");
    const findings = summarise(await createEngine().lintText(code, { filePath: path }));
    expect(findings.map((finding) => `${finding.rule}@${String(finding.line)}`).sort()).toEqual([
      "sonarjs/no-all-duplicated-branches@7",
      "sonarjs/no-invariant-returns@5",
    ]);
    expect(readFileSync(path, "utf8")).toBe(unchangedSource);
  }, 120_000);
});

describe("rerunWithLargerHeap", () => {
  const rerun = (child, env = {}) => {
    const spawn = vi.fn(() => child);
    const exit = vi.fn();
    const write = vi.fn();
    rerunWithLargerHeap("/x/check-sonar-rules.mjs", ["--base", "dev"], { spawn, exit, write, env });
    return { spawn, exit, write };
  };

  it("passes argv after the script with the heap flag and marks the child", () => {
    const { spawn } = rerun({ status: 0 }, { PATH: "p" });
    const [executable, args, options] = spawn.mock.calls[0];
    expect(executable).toBe(process.execPath);
    expect(args).toEqual([
      `--max-old-space-size=${String(SONAR_RULES_HEAP_MB)}`,
      "/x/check-sonar-rules.mjs",
      "--base",
      "dev",
    ]);
    expect(options.env).toEqual({ PATH: "p", [SONAR_RULES_HEAP_RERUN_ENV]: "1" });
  });

  it("propagates the child's exit status", () => {
    const { exit, write } = rerun({ status: 3 });
    expect(exit).toHaveBeenCalledExactlyOnceWith(3);
    expect(write).not.toHaveBeenCalled();
  });

  it("names the signal and exits 1 when the child was killed", () => {
    const { exit, write } = rerun({ status: null, signal: "SIGKILL" });
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("SIGKILL"));
  });

  it("does not re-execute when the marker is set, whatever the heap limit", () => {
    const small = 1024 * 1024 * 1024;
    expect(shouldRerunWithLargerHeap({}, small)).toBe(true);
    expect(shouldRerunWithLargerHeap({ [SONAR_RULES_HEAP_RERUN_ENV]: "1" }, small)).toBe(false);
  });
});

// #4573: one engine kept every type-aware program of a wide diff resident and ran out of the hosted
// runner's heap, so each analysis group runs in a process of its own.
describe("analysis groups", () => {
  it("groups a file by its workspace package, else by its top-level folder", () => {
    expect(lintGroupOf("packages/keiko-server/src/a.ts")).toBe("packages/keiko-server");
    expect(lintGroupOf("packages/keiko-ui/src/lib/b.tsx")).toBe("packages/keiko-ui");
    expect(lintGroupOf("scripts/lib/c.mjs")).toBe("scripts");
    expect(lintGroupOf("eslint.config.mjs")).toBe(".");
    expect(lintGroupOf("vitest.config.ts")).toBe(".");
    expect(lintGroupOf("packages/x.mjs")).toBe("packages");
  });

  // #4667: the four files beside tests/e2e/servers' own project opened it beside the root program,
  // and with the rest of tests/ in one process they needed 10 GB on Linux, past the 8 GB heap.
  it("gives the files of a nested TypeScript project their own group", () => {
    expect(lintGroupOf("tests/e2e/servers/coding-runtime-server-shared.test.ts")).toBe(
      "tests/e2e/servers",
    );
    expect(lintGroupOf("tests/e2e/support/a.ts")).toBe("tests");
    const nested = (dir) => dir === "packages/keiko-a/fixtures/app";
    expect(lintGroupOf("packages/keiko-a/fixtures/app/src/x.ts", nested)).toBe(
      "packages/keiko-a/fixtures/app",
    );
    expect(lintGroupOf("packages/keiko-a/src/x.ts", nested)).toBe("packages/keiko-a");
    expect(lintGroupOf("packages/keiko-a/src/x.ts", () => true)).toBe("packages/keiko-a/src");
    // The package's own tsconfig is the package group, never a group of its own.
    expect(lintGroupOf("packages/keiko-a/x.ts", () => true)).toBe("packages/keiko-a");
  });

  it("keeps every file exactly once, grouped in first-seen order", () => {
    const files = [
      "packages/keiko-server/src/a.ts",
      "scripts/b.mjs",
      "packages/keiko-server/src/c.ts",
      "packages/keiko-ui/src/d.tsx",
    ];
    expect(groupLintFiles(files)).toEqual([
      ["packages/keiko-server/src/a.ts", "packages/keiko-server/src/c.ts"],
      ["scripts/b.mjs"],
      ["packages/keiko-ui/src/d.tsx"],
    ]);
  });

  // #4667: a whole-tree run gave one process a package's 2,700 files and exhausted its heap.
  it("splits a group larger than the bound into consecutive parts, each file once", () => {
    const files = Array.from(
      { length: 5 },
      (_, index) => `packages/keiko-a/src/f${String(index)}.ts`,
    );
    expect(groupLintFiles([...files, "scripts/y.mjs"], 2)).toEqual([
      [files[0], files[1]],
      [files[2], files[3]],
      [files[4]],
      ["scripts/y.mjs"],
    ]);
    expect(groupLintFiles(files).flat()).toEqual(files);
    expect(SONAR_RULES_GROUP_MAX_FILES).toBeGreaterThan(0);
  });

  // #4667: a part of 400 beside one of 10 keeps nearly the whole package's memory in one process.
  it("splits a group into even parts, none above the bound", () => {
    const tests = Array.from({ length: 220 }, (_, index) => `tests/t${String(index)}.test.ts`);
    expect(groupLintFiles(tests, 200).map((part) => part.length)).toEqual([110, 110]);
    const many = Array.from(
      { length: 2746 },
      (_, index) => `packages/keiko-b/src/f${String(index)}.ts`,
    );
    const parts = groupLintFiles(many);
    expect(parts.flat()).toEqual(many);
    expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(
      SONAR_RULES_GROUP_MAX_FILES,
    );
    expect(
      Math.max(...parts.map((part) => part.length)) - Math.min(...parts.map((part) => part.length)),
    ).toBeLessThanOrEqual(1);
  });

  it("lints each group separately and returns every group's results", async () => {
    const seen = [];
    const results = await lintChangedFiles(
      ["packages/keiko-a/src/x.ts", "scripts/y.mjs", "packages/keiko-a/src/z.ts"],
      async (group) => {
        seen.push(group);
        return group.map((filePath) => ({ filePath, messages: [] }));
      },
    );
    expect(seen).toEqual([
      ["packages/keiko-a/src/x.ts", "packages/keiko-a/src/z.ts"],
      ["scripts/y.mjs"],
    ]);
    expect(results.map((result) => result.filePath)).toEqual([
      "packages/keiko-a/src/x.ts",
      "packages/keiko-a/src/z.ts",
      "scripts/y.mjs",
    ]);
  });

  it("keeps only the fields the verdict reads", () => {
    expect(
      serialiseResults([
        {
          filePath: "/r/a.ts",
          source: "secret-free but large",
          messages: [{ line: 2, message: "m", ruleId: "sonarjs/x", column: 4, fatal: undefined }],
        },
        { filePath: "/r/b.ts", messages: [{ line: 1, message: "parse", fatal: true }] },
      ]),
    ).toEqual([
      {
        filePath: "/r/a.ts",
        messages: [{ fatal: false, line: 2, message: "m", ruleId: "sonarjs/x" }],
      },
      { filePath: "/r/b.ts", messages: [{ fatal: true, line: 1, message: "parse", ruleId: null }] },
    ]);
  });
});

describe("lintGroupInChild", () => {
  const spawnReturning = (child) => vi.fn(() => child);

  it("starts the script as a marked group process with the raised heap and the files on stdin", () => {
    const analysed = [{ filePath: resolve(repoRoot, "scripts/a.mjs"), messages: [] }];
    const spawn = spawnReturning({
      status: 0,
      output: [null, null, null, JSON.stringify(analysed)],
    });
    expect(
      lintGroupInChild(["scripts/a.mjs"], { spawn, script: "/x/s.mjs", env: { PATH: "p" } }),
    ).toEqual(analysed);
    const [executable, args, options] = spawn.mock.calls[0];
    expect(executable).toBe(process.execPath);
    expect(args).toEqual([`--max-old-space-size=${String(SONAR_RULES_HEAP_MB)}`, "/x/s.mjs"]);
    expect(options.env).toEqual({
      PATH: "p",
      [SONAR_RULES_HEAP_RERUN_ENV]: "1",
      [SONAR_RULES_GROUP_ENV]: "1",
    });
    expect(options.input).toBe(JSON.stringify(["scripts/a.mjs"]));
    expect(options.stdio[3]).toBe("pipe");
  });

  it("fails instead of passing when a requested file has no result", () => {
    const analysed = [{ filePath: resolve(repoRoot, "scripts/a.mjs"), messages: [] }];
    const spawn = spawnReturning({
      status: 0,
      output: [null, null, null, JSON.stringify(analysed)],
    });
    expect(() => lintGroupInChild(["scripts/a.mjs", "scripts/b.mjs"], { spawn })).toThrow(
      "no result for 1 file(s)",
    );
  });

  it("fails instead of passing when a group process ends with a status", () => {
    const spawn = spawnReturning({ status: 134, output: [null, null, null, ""] });
    expect(() => lintGroupInChild(["a.mjs"], { spawn })).toThrow("ended by status 134");
  });

  it("fails and names the signal when a group process is killed", () => {
    const spawn = spawnReturning({ status: null, signal: "SIGABRT", output: [] });
    expect(() => lintGroupInChild(["a.mjs", "b.mjs"], { spawn })).toThrow(
      "the analysis of 2 file(s) ended by signal SIGABRT",
    );
  });

  it("rethrows a process that could not start", () => {
    const spawn = spawnReturning({ error: new Error("spawn ENOENT") });
    expect(() => lintGroupInChild(["a.mjs"], { spawn })).toThrow("spawn ENOENT");
  });

  it("reports through a real group process what the engine reports in place", async () => {
    const relative = "scripts/sonar-rules-group-probe.mjs";
    const path = resolve(repoRoot, relative);
    const code = [
      "export function probe(flag) {",
      "  if (flag) {",
      "    return 1;",
      "  } else {",
      "    return 1;",
      "  }",
      "}",
      "",
    ].join("\n");
    writeFileSync(path, code);
    try {
      const inPlace = summarise(await createEngine().lintFiles([path]));
      expect(inPlace.length).toBeGreaterThan(0);
      expect(summarise(lintGroupInChild([path]))).toEqual(inPlace);
    } finally {
      rmSync(path, { force: true });
    }
  }, 120_000);
});

describe("timing guard on changed test files", () => {
  async function evaluateTest(source) {
    const diff = "packages/keiko-ui/src/example.test.tsx\n";
    const run = ([task]) => {
      if (task === "merge-base") return "before";
      if (task === "diff") return diff;
      if (task === "show") return source;
      throw new Error("Unexpected read");
    };
    return evaluate({ argv: ["--scope=changed"], exists: () => true, lint: async () => [], run });
  }

  it.each([
    "const dialog = await screen.findByRole('alertdialog'); expect(within(dialog).getByRole('button')).toHaveFocus();",
    "const el = await screen.findByText('Done'); expect(el.parentElement.scrollTop).toBe(280);",
    "await screen.findByRole('dialog'); expect(title).toBeVisible(); expect(cancel).toHaveFocus();",
    "expect(await screen.findByTestId('output')).toHaveAttribute('data-state', state);",
    "await screen.findByRole('dialog'); expect(document.activeElement).toBe(cancel);",
    "await screen.findByText('Done'); await waitFor(() => expect(title).toBeVisible()); expect(ok).toHaveFocus();",
    "const button = await screen.findByRole('button'); expect(button).toBeDisabled(); expect(button).toHaveFocus();",
    "await screen.findByRole('button'); if (open) { expect(field).toHaveFocus(); }",
    "await screen.findByRole('button'); expect(panel.scrollLeft).toBe(5);",
    "await screen.findByRole('button'); await new Promise(r => setTimeout(r, 20));",
    "vi.useFakeTimers(); vi.useRealTimers(); await new Promise(r => window.setTimeout(r, 25));",
    "if (manual) vi.useFakeTimers(); await new Promise(r => setTimeout(r, 25));",
    "vi.useFakeTimers({ toFake: ['Date'] }); await new Promise(r => setTimeout(r, 25));",
    "expect(await screen.findByTestId('apply')).not.toBeDisabled();",
    "expect(await screen.findByTestId('status')).toHaveTextContent(label);",
    "const button = await screen.findByTestId('approve'); expect(button).toBeEnabled();",
    "const status = await screen.findByTestId('status'); expect(status).toHaveTextContent(label);",
    "await screen.findByRole('dialog'); await waitFor(() => expect(a).toHaveFocus()); expect(b).toHaveFocus();",
    "await waitFor(() => expect(client.read).toHaveBeenCalled()); expect(screen.getByText('No commits yet')).toBeInTheDocument();",
    "vi.useFakeTimers(); await new Promise(r => setTimeout(r, 25)); await vi.advanceTimersByTimeAsync(25);",
    "vi.useFakeTimers(); const reply = async () => { await new Promise(r => setTimeout(r, 25)); }; vi.useRealTimers(); await reply(); await vi.advanceTimersByTimeAsync(25);",
    "vi.useFakeTimers({ toFake: ['Date'] }); const reply = async () => { await new Promise(r => setTimeout(r, 25)); }; await reply(); await vi.advanceTimersByTimeAsync(25);",
    "await screen.findByRole('dialog'); await waitFor(() => expect(client.read).toHaveBeenCalled()); expect(cancel).toHaveFocus();",
    "await screen.findByRole('dialog'); expect(document.activeElement === cancel).toBe(true);",
    "await screen.findByText('Done'); expect(Math.round(panel.scrollTop)).toBe(5);",
    "vi.useFakeTimers(); const reply = async () => { await new Promise(r => setTimeout(r, 25)); }; await vi.advanceTimersByTimeAsync(25); vi.useRealTimers(); await reply();",
    "vi.useFakeTimers({ toFake: ['Date'] }); const reply = async () => { expect(vi.isFakeTimers()).toBe(true); await new Promise(r => window.setTimeout(r, 25)); }; await reply();",
    "vi.useFakeTimers(); const reply = async () => { await new Promise(r => window.setTimeout(r, 25)); }; await vi.advanceTimersByTimeAsync(25); vi.useRealTimers(); await reply();",
    "const notice = await screen.findByTestId('notice'); await screen.findByRole('dialog'); expect(notice).toHaveTextContent(label);",
    "await new Promise(r => window.setTimeout(r, 25));",
    "await new Promise(r => globalThis.setTimeout(r, 25));",
    "await new Promise(r => setTimeout(r, 25));",
    "const began = performance.now(); parse(); expect(performance.now()-began).toBeLessThan(12);",
  ])("rejects a host-dependent verdict in %s", async (code) => {
    const verdict = await evaluateTest("async function check() { " + code + " }");
    expect(verdict.ok).toBe(false);
    expect(verdict.failures[0]).toContain("example.test.tsx:1");
  });

  it.each([
    "await screen.findByRole('dialog'); await waitFor(() => expect(cancel).toHaveFocus());",
    "const b = await screen.findByRole('button'); b.focus(); expect(b).toHaveFocus();",
    "await screen.findByText('Done'); await user.tab(); expect(field).toHaveFocus();",
    "expect(await screen.findByText('Done')).toBeInTheDocument();",
    "await waitFor(() => expect(screen.getByTestId('state')).toHaveAttribute('data-state', state));",
    "render(<Dialog />); expect(cancel).toHaveFocus();",
    "await screen.findByRole('dialog'); await waitFor(() => expect(cancel).toHaveFocus()); expect(cancel).toHaveFocus();",
    "await screen.findByRole('dialog'); const other = () => expect(field).toHaveFocus();",
    "await screen.findByRole('dialog'); await waitFor(() => expect(panel.scrollTop).toBe(5));",
    "const field = await screen.findByRole('textbox'); await user.click(field); expect(field).toHaveFocus();",
    "const color: string = 'blue'; render(<Icon color={color} />);",
    "vi.useFakeTimers(); const reply = async () => { expect(vi.isFakeTimers()).toBe(true); await new Promise(r => window.setTimeout(r, 50)); }; const pending = reply(); await vi.advanceTimersByTimeAsync(50); await pending;",
    "await waitFor(() => expect(screen.getByTestId('status')).toHaveTextContent(label));",
    "await waitFor(() => expect(screen.getByTestId('apply')).not.toBeDisabled());",
    "expect(await screen.findByText('Done')).toHaveTextContent('Done');",
    "const trigger = await screen.findByTestId('open'); await user.click(trigger); expect(trigger).toBeDisabled();",
    "await waitFor(() => expect(client.read).toHaveBeenCalled()); expect(await screen.findByText('No commits yet')).toBeInTheDocument();",
    "const button = await screen.findByRole('button', { enabled: true }); expect(button).toBeInTheDocument();",
    "const notice = await screen.findByTestId('notice'); { const notice = document.body; expect(notice).toHaveTextContent('Done'); }",
    "vi.useFakeTimers(); await vi.advanceTimersByTimeAsync(25);",
  ])("keeps a condition or explicit action in %s", async (code) => {
    expect((await evaluateTest("async function check() { " + code + " }")).ok).toBe(true);
  });
});
