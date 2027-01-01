#!/usr/bin/env node
// Runs SonarCloud's rule engine locally, over the pull-request diff (Issue #2699).
//
// SonarCloud's quality gate blocks on `new_violations`, `new_security_rating`,
// `new_reliability_rating` and `new_maintainability_rating` — all of them decided by rules that were
// invisible on a developer machine, because `eslint-plugin-sonarjs` was not installed. So the only
// way to learn that a diff violated one was to push and read the hosted analysis, which makes a
// required gate the discovery mechanism instead of the confirmation of a known answer.
//
// Scope matches Sonar's: only files this branch changed against its base. A pre-existing finding in
// untouched code is not this diff's to answer for, exactly as Sonar's new-code period decides. The
// one exception is a change to the rule engine itself, which is checked against every source file
// (see `ruleEngineChanged`).

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";

import { ESLint } from "eslint";
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";

import { changedUiTimingFailures } from "./lib/changed-ui-timing.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import {
  isTestPath,
  sonarExclusionMatchers,
  sonarWildcardMatcher,
} from "./sonar-analysis-scope.mjs";
import {
  KEIKO_SONAR_PLUGIN,
  KEIKO_SONAR_PREFIX,
  STARTS_ENDS_RULE,
  keikoSonarPlugin,
  onAddedLines,
} from "./sonar-starts-ends-rule.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LINTABLE = /\.(?:ts|tsx|mjs|cjs|js|jsx)$/u;

function git(args) {
  return execFileSync(resolveHostExecutable("git"), args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

// On pull requests Core quality checks the diff (changed). A change to the rule engine
// also triggers analysis of every source file in sonar-rules-engine (engine). Repository lint
// runs in separate shards. A local run defaults to full, combining both Sonar scopes.
export const SONAR_RULES_SCOPES = Object.freeze(["changed", "engine", "full"]);

/** The requested scope, `full` when none is named, or undefined for a name this gate does not know. */
export function resolveScope(argv) {
  const explicit = argv.find((entry) => entry.startsWith("--scope="));
  if (explicit === undefined) return "full";
  const scope = explicit.slice("--scope=".length);
  return SONAR_RULES_SCOPES.includes(scope) ? scope : undefined;
}

export function resolveBaseRef(argv, env) {
  const explicit = argv.find((entry) => entry.startsWith("--base="));
  if (explicit !== undefined) return explicit.slice("--base=".length);
  return env.KEIKO_NEW_CODE_BASE_REF ?? "origin/dev";
}

/** A file named as a test (`*.test.*`, `*.spec.*`): SonarCloud runs its test-file rules there. */
export function isNamedTestFile(path) {
  return /\.(?:test|spec)\.[^/]+$/u.test(path);
}

// What decides which rules report (#4667): the installed engine packages, the organisation's
// quality profile and this gate's own engine setup. A change to any of them can turn code nobody
// touched into a finding. A diff-scoped run meets that finding only in the next pull request that
// happens to touch the file, after the change has reached `dev`, so that unrelated pull request is
// the one that turns red. Such a change is therefore checked against every source file, and it
// lands together with the repair of everything it now reports.
export const RULE_ENGINE_FILES = Object.freeze([
  "scripts/check-sonar-rules.mjs",
  "scripts/sonar-quality-profile.json",
  "scripts/sonar-starts-ends-rule.mjs",
]);
export const RULE_ENGINE_PACKAGES = Object.freeze([
  "eslint",
  "eslint-plugin-sonarjs",
  "typescript-eslint",
]);
const LOCKFILE = "package-lock.json";

/** The locked version of each rule engine package, read from a lockfile's text. */
export function ruleEngineVersions(lockText) {
  const packages = JSON.parse(lockText).packages ?? {};
  return RULE_ENGINE_PACKAGES.map((name) => packages[`node_modules/${name}`]?.version ?? null);
}

/** Whether the diff changes what the rules report: an engine file or an engine package version. */
export function ruleEngineChanged(changedNames, readAt, base) {
  const changed = new Set(changedNames.split("\n").map((entry) => entry.trim()));
  if (RULE_ENGINE_FILES.some((file) => changed.has(file))) return true;
  if (!changed.has(LOCKFILE)) return false;
  const before = ruleEngineVersions(readAt(base, LOCKFILE));
  const after = ruleEngineVersions(readAt("HEAD", LOCKFILE));
  return before.some((version, index) => version !== after[index]);
}

/**
 * Changed, still-present, lintable files — the set Sonar would treat as new code: its main scope,
 * plus the files named as tests, which the engine checks only with the test-file rules.
 */
export function changedLintableFiles(names, exists) {
  return names
    .split("\n")
    .map((entry) => entry.trim())
    .filter(
      (entry) =>
        entry.length > 0 && LINTABLE.test(entry) && (!isTestPath(entry) || isNamedTestFile(entry)),
    )
    .filter((entry) => exists(entry));
}

// SonarCloud raises no issue on a line that carries a `NOSONAR` comment, whatever the rule (#4525).
// Only a comment token counts: the word inside a string literal suppresses nothing there, so the
// comments come from the parser, never from the raw line. A comment suppresses the line it starts
// on.
const NOSONAR = /\bNOSONAR\b/u;

function suppressedLines(result, readSource) {
  const source = result.source ?? readSource(result.filePath);
  const { ast } = tseslint.parser.parseForESLint(source, {
    comment: true,
    loc: true,
    ecmaVersion: "latest",
    sourceType: "module",
    ecmaFeatures: { jsx: result.filePath.endsWith("x") },
  });
  return new Set(
    ast.comments
      .filter((comment) => NOSONAR.test(comment.value))
      .map((comment) => comment.loc.start.line),
  );
}

function isSonarRule(rule) {
  return rule.startsWith("sonarjs/") || rule.startsWith(KEIKO_SONAR_PREFIX);
}

export function summarise(results, readSource = (path) => readFileSync(path, "utf8")) {
  const findings = [];
  for (const result of results) {
    // A file the engine could not parse (or type) was not analysed at all; passing it would hide
    // every finding it holds, so it fails like a finding.
    const sonarMessages = result.messages.filter(
      (message) => message.fatal === true || isSonarRule(String(message.ruleId ?? "")),
    );
    if (sonarMessages.length === 0) continue;
    // A fatal message is never suppressed, and a file that did not parse has no comment tokens.
    const suppressed = sonarMessages.some((message) => message.fatal === true)
      ? new Set()
      : suppressedLines(result, readSource);
    for (const message of sonarMessages) {
      if (message.fatal !== true && suppressed.has(message.line)) continue;
      findings.push(finding(result.filePath, message));
    }
  }
  return findings;
}

function finding(filePath, message) {
  return {
    line: message.line,
    message: message.message,
    path: filePath.startsWith(repoRoot) ? filePath.slice(repoRoot.length + 1) : filePath,
    rule: message.fatal === true ? "parse-error" : String(message.ruleId),
  };
}

// SonarCloud analyses with the organisation's quality profile, not the plugin's `recommended` set:
// 19 recommended rules are inactive for TypeScript there (#4525). The snapshot lists the rule keys
// each language's profile activates; refresh it when the organisation changes its profile
// (docs/qa/local-sonar.md).
export const QUALITY_PROFILE = JSON.parse(
  readFileSync(resolve(repoRoot, "scripts/sonar-quality-profile.json"), "utf8"),
);

const TYPESCRIPT_FILES = ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.cts"];
const UI_ROOT = resolve(repoRoot, "packages/keiko-ui");
const JAVASCRIPT_FILES = ["**/*.js", "**/*.jsx", "**/*.mjs", "**/*.cjs"];

// SonarCloud reads `sonar-project.properties`: a file its exclusions name is never analysed, and an
// issue one of its `sonar.issue.ignore.multicriteria` entries names is never raised. This gate reads
// the same file, so neither a diff that touches such a file nor a whole-tree run reports what
// SonarCloud does not (#4667).
const SONAR_PROPERTIES = readFileSync(resolve(repoRoot, "sonar-project.properties"), "utf8");

/** Whether SonarCloud analyses a path at all: its test or main exclusions do not name it. */
export function analysedBySonar(path, exclusions = sonarExclusionMatchers(SONAR_PROPERTIES)) {
  const side = isTestPath(path) ? "tests" : "sources";
  return !exclusions[side].some((matches) => matches(path));
}

const ISSUE_IGNORE = "sonar.issue.ignore.multicriteria";

/** The project's issue ignores: a rule-key and a resource-key matcher per declared entry. */
export function sonarIssueIgnores(properties = SONAR_PROPERTIES) {
  const values = new Map();
  for (const line of properties.split(/\r\n?|\n/u)) {
    const separator = line.indexOf("=");
    const key = separator < 0 ? "" : line.slice(0, separator).trim();
    if (key === ISSUE_IGNORE || key.startsWith(`${ISSUE_IGNORE}.`)) {
      values.set(key, line.slice(separator + 1).trim());
    }
  }
  const ids = (values.get(ISSUE_IGNORE) ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  return ids.map((id) => {
    const ruleKey = values.get(`${ISSUE_IGNORE}.${id}.ruleKey`);
    const resourceKey = values.get(`${ISSUE_IGNORE}.${id}.resourceKey`);
    if (ruleKey === undefined || resourceKey === undefined) {
      throw new Error(`the Sonar issue ignore "${id}" names no ruleKey or no resourceKey`);
    }
    return { rule: sonarWildcardMatcher(ruleKey), resource: sonarWildcardMatcher(resourceKey) };
  });
}

/** The Sonar language a path is analysed in. */
export function sonarLanguageOf(path) {
  return /\.(?:ts|tsx|mts|cts)$/u.test(path) ? "typescript" : "javascript";
}

/** Whether one of the project's issue ignores names this finding's rule and file. */
export function ignoredBySonarProperties(finding, ignores = sonarIssueIgnores(), plugin = sonarjs) {
  if (!finding.rule.startsWith("sonarjs/")) return false;
  const key = sonarRuleKey(plugin.rules[finding.rule.slice("sonarjs/".length)]);
  if (key === undefined) return false;
  const ruleKey = `${sonarLanguageOf(finding.path)}:${key}`;
  return ignores.some((ignore) => ignore.rule(ruleKey) && ignore.resource(finding.path));
}

/** The SonarCloud rule key (`S4782`) a plugin rule implements, read from its documentation link. */
export function sonarRuleKey(rule) {
  return /\/(S\d+)(?:\/|$)/u.exec(String(rule?.meta?.docs?.url ?? ""))?.[1];
}

/** The plugin's recommended rules that the given profile language actually activates. */
export function profileRules(language, plugin = sonarjs, profile = QUALITY_PROFILE) {
  const active = new Set(profile[language]);
  return Object.fromEntries(
    Object.entries(plugin.configs.recommended.rules).filter(([name, level]) => {
      if (level === "off" || level === 0) return false;
      const key = sonarRuleKey(plugin.rules[name.slice("sonarjs/".length)]);
      return key !== undefined && active.has(key);
    }),
  );
}

// eslint-plugin-sonarjs 4.2.3 turned `no-empty-test-file` (S2187) off in `recommended`, because the
// rule reports every file without a test call; SonarCloud runs it on test sources only while its
// quality profile still activates it. Without this the gate silently lost the rule, so it is
// layered on for files that name themselves tests. A rule the plugin no longer ships fails closed.
export const TEST_FILE_RULE = "sonarjs/no-empty-test-file";
const testFilesOf = (extensions) => ["test", "spec"].map((kind) => `**/*.${kind}.{${extensions}}`);
// Sonar analyses a test only with its test-file rules, so the main profile never reaches one.
const NAMED_TEST_FILES = [...testFilesOf("ts,tsx,mts,cts"), ...testFilesOf("js,jsx,mjs,cjs")];

/** S6557 while the given profile language activates it, like every other rule of this gate. */
export function startsEndsRules(language, profile = QUALITY_PROFILE) {
  return profile[language].includes("S6557") ? { [STARTS_ENDS_RULE]: "error" } : {};
}

/** The test-file-only rules the given profile language activates. */
export function testFileRules(language, plugin = sonarjs, profile = QUALITY_PROFILE) {
  const rule = plugin.rules[TEST_FILE_RULE.slice("sonarjs/".length)];
  if (rule === undefined)
    throw new Error(`the Sonar rule ${TEST_FILE_RULE} is not shipped by the installed plugin`);
  const key = sonarRuleKey(rule);
  return key !== undefined && new Set(profile[language]).has(key)
    ? { [TEST_FILE_RULE]: "error" }
    : {};
}

/** A TypeScript file under the UI package, whose own ESLint config carries no type information. */
export function isUiTypeScriptFile(path) {
  return path.startsWith(UI_ROOT + sep) && /\.tsx?$/u.test(path);
}

function startsEndsConfigs() {
  return [
    {
      files: TYPESCRIPT_FILES,
      ignores: NAMED_TEST_FILES,
      plugins: { [KEIKO_SONAR_PLUGIN]: keikoSonarPlugin },
      rules: startsEndsRules("typescript"),
    },
    {
      files: JAVASCRIPT_FILES,
      ignores: NAMED_TEST_FILES,
      plugins: { [KEIKO_SONAR_PLUGIN]: keikoSonarPlugin },
      rules: startsEndsRules("javascript"),
    },
  ];
}

// The repository's own flat configs still apply; these rules are layered on top, so parsing and
// globals stay exactly as `npm run lint` sees them. The UI's own config lints without type
// information, but SonarCloud analyses UI files with `packages/keiko-ui/tsconfig.json`; without it
// a type-aware rule such as S4782 cannot see `exactOptionalPropertyTypes` and reports what
// SonarCloud does not (#4525).
export function createEngine() {
  return new ESLint({
    cwd: repoRoot,
    overrideConfig: [
      {
        files: TYPESCRIPT_FILES,
        ignores: NAMED_TEST_FILES,
        plugins: { sonarjs },
        rules: profileRules("typescript"),
      },
      {
        files: JAVASCRIPT_FILES,
        ignores: NAMED_TEST_FILES,
        plugins: { sonarjs },
        rules: profileRules("javascript"),
      },
      {
        files: testFilesOf("ts,tsx,mts,cts"),
        plugins: { sonarjs },
        rules: testFileRules("typescript"),
      },
      {
        files: testFilesOf("js,jsx,mjs,cjs"),
        plugins: { sonarjs },
        rules: testFileRules("javascript"),
      },
      ...startsEndsConfigs(),
      {
        // No tsconfig includes a JSX file outside the UI (the design-system icon specification), so
        // the project service cannot open it and the file failed as unparseable. It is parsed like
        // the repository's `.js` files, without type information, as SonarCloud analyses it (#4667).
        files: ["**/*.jsx"],
        ...tseslint.configs.disableTypeChecked,
      },
      {
        // A function, not a glob: override globs resolve against the config that owns the file,
        // which for UI files is the UI's own directory.
        files: [isUiTypeScriptFile],
        languageOptions: {
          parserOptions: {
            projectService: true,
            tsconfigRootDir: UI_ROOT,
          },
        },
      },
    ],
  });
}

const ownsTypeScriptProject = (dir) => existsSync(resolve(repoRoot, dir, "tsconfig.json"));

/**
 * The analysis group of a changed file: the folder of the nearest TypeScript project nested inside
 * its workspace package or top-level folder, else that package or folder; the files at the
 * repository root share one group. A nested project opens its own program beside the folder's, so
 * its files analysed with the folder's held both: the root tests' 216 files needed 4.7 GB on Linux,
 * the four beside `tests/e2e/servers`' project 5.8 GB, and all of them in one process 10 GB, past
 * the hosted runner's 8 GB heap (#4667).
 */
export function lintGroupOf(path, hasProject = ownsTypeScriptProject) {
  const parts = path.split("/");
  if (parts.length === 1) return ".";
  const folder = parts[0] === "packages" && parts.length > 2 ? `packages/${parts[1]}` : parts[0];
  for (let end = parts.length - 1; end > folder.split("/").length; end -= 1) {
    const dir = parts.slice(0, end).join("/");
    if (hasProject(dir)) return dir;
  }
  return folder;
}

// The most files one analysis process lints. A whole-tree run (a rule engine change) handed the
// server package's 2,700 files to one process, which ran out of its 8 GB heap (#4667); a diff
// rarely comes near this bound.
export const SONAR_RULES_GROUP_MAX_FILES = 400;

/**
 * The changed files split into analysis groups, in first-seen order: one per package or top-level
 * folder, and a package larger than `maxFiles` in consecutive parts of at most that many files.
 * The parts of one package are as even as possible, so 410 files make two parts of 205, not one
 * of 400 that needs nearly the whole package's memory and one of 10.
 */
export function groupLintFiles(files, maxFiles = SONAR_RULES_GROUP_MAX_FILES) {
  const groups = new Map();
  for (const file of files) {
    const key = lintGroupOf(file);
    groups.set(key, [...(groups.get(key) ?? []), file]);
  }
  return [...groups.values()].flatMap((group) => {
    const count = Math.ceil(group.length / maxFiles);
    const boundary = (index) => Math.ceil((index * group.length) / count);
    return Array.from({ length: count }, (_, index) =>
      group.slice(boundary(index), boundary(index + 1)),
    );
  });
}

export const SONAR_RULES_GROUP_ENV = "KEIKO_SONAR_RULES_GROUP";

// The child hands its results back on file descriptor 3, so a plugin that writes a warning to
// stdout or stderr cannot corrupt them.
const RESULT_FD = 3;

/** The fields `summarise` reads from an ESLint result, as plain JSON. */
export function serialiseResults(results) {
  return results.map((result) => ({
    filePath: result.filePath,
    messages: result.messages.map((message) => ({
      fatal: message.fatal === true,
      line: message.line,
      message: message.message,
      ruleId: message.ruleId ?? null,
    })),
  }));
}

// Every type-aware program the diff reaches stays resident in one ESLint engine, so a diff across
// the server, the UI and the smaller packages exhausted the hosted runner's 8 GB heap (#4573). Each
// group is analysed in its own process, which frees its programs when it exits.
export function lintGroupInChild(
  files,
  { spawn = spawnSync, script = fileURLToPath(import.meta.url), env = process.env } = {},
) {
  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${String(SONAR_RULES_HEAP_MB)}`, script],
    {
      env: { ...env, [SONAR_RULES_HEAP_RERUN_ENV]: "1", [SONAR_RULES_GROUP_ENV]: "1" },
      input: JSON.stringify(files),
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["pipe", "inherit", "inherit", "pipe"],
    },
  );
  if (child.error !== undefined) throw child.error;
  if (child.status !== 0) {
    const ended =
      child.status === null ? `signal ${String(child.signal)}` : `status ${String(child.status)}`;
    throw new Error(`the analysis of ${String(files.length)} file(s) ended by ${ended}`);
  }
  const results = JSON.parse(String(child.output[RESULT_FD]));
  const analysed = new Set(results.map((result) => result.filePath));
  const missing = files.filter((file) => !analysed.has(resolve(repoRoot, file)));
  if (missing.length > 0)
    throw new Error(`the analysis returned no result for ${String(missing.length)} file(s)`);
  return results;
}

export async function lintChangedFiles(files, lintGroup = lintGroupInChild) {
  const results = [];
  // One group at a time: each group process may take the whole analysis heap.
  for (const group of groupLintFiles(files)) results.push(...(await lintGroup(group))); // NOSONAR javascript:S9382 -- groups run one after another so their heaps never add up
  return results;
}

async function lintGroupMain() {
  const files = JSON.parse(readFileSync(0, "utf8"));
  const results = await createEngine().lintFiles(files);
  writeFileSync(RESULT_FD, JSON.stringify(serialiseResults(results)));
}

/**
 * The whole verdict as data: what to print and how to exit. Exported, with injectable
 * collaborators, so every branch — unresolvable base, empty diff, clean lint, violations — is
 * reachable from a test without spawning git or loading the rule engine (#2699).
 */
export async function evaluate({
  argv = [],
  env = {},
  run = git,
  exists = existsInTree,
  lint = lintChangedFiles,
  analysed = analysedBySonar,
  ignored = ignoredBySonarProperties,
}) {
  const input = readRunInput(argv, env, run);
  if (input.failure !== undefined) return { failures: [input.failure], ok: false };
  const { scope, base } = input;
  const { files, whole, timingFiles } = filesToLint({ run, base, exists, analysed, scope });
  const diffOf = (path) => run(["diff", "-U0", `${base}..HEAD`, "--", path]);
  const sonar = await checkFiles({ files, whole, scope, lint, ignored, diffOf });
  // Core quality runs the changed scope. Keep timing diagnostics independent of the
  // SonarCloud profile and its issue exclusions, including when both checks fail.
  const timing = changedUiTimingFailures(timingFiles, run);
  if (timing.length === 0) return sonar;
  return { failures: [...timing, ...sonar.failures], ok: false };
}

async function checkFiles({ files, whole, scope, lint, ignored, diffOf }) {
  if (files.length === 0) return { failures: [], ok: true, summary: emptySummary(scope, whole) };
  const reported = summarise(await lint(files)).filter((finding) => !ignored(finding));
  const findings = onAddedLines(reported, diffOf);
  return verdictFor(findings, files.length, whole);
}

// The scope and the merge base a run answers for, or the one line that says why it cannot run.
function readRunInput(argv, env, run) {
  const scope = resolveScope(argv);
  if (scope === undefined) {
    return {
      failure: `sonar-rules: FAIL - unknown scope; name one of ${SONAR_RULES_SCOPES.join(", ")}.`,
    };
  }
  const baseRef = resolveBaseRef(argv, env);
  const base = mergeBase(run, baseRef);
  if (base === undefined) {
    return {
      failure:
        `sonar-rules: FAIL - cannot resolve "${baseRef}" against HEAD. Fetch the base ` +
        "(`git fetch origin dev`) or name another one with `--base=<ref>`.",
    };
  }
  return { scope, base };
}

function mergeBase(run, baseRef) {
  try {
    return run(["merge-base", baseRef, "HEAD"]).trim();
  } catch {
    return undefined;
  }
}

function emptySummary(scope, whole) {
  if (whole)
    return "sonar-rules: PASS — the rule engine changed but no source files are in Sonar's main scope.";
  return scope === "engine"
    ? "sonar-rules: PASS — the rule engine did not change, so no file needs the whole-tree check."
    : "sonar-rules: PASS — no changed source files in Sonar's main scope.";
}

/**
 * The files to lint for a scope: the changed ones, or every tracked one when the rule engine
 * changed; `changed` never widens to the tree, and `engine` lints nothing while the engine stands.
 */
function filesToLint({ run, base, exists, analysed, scope }) {
  const changedNames = run(["diff", "--name-only", `${base}..HEAD`, "--"]);
  const whole =
    scope !== "changed" &&
    ruleEngineChanged(changedNames, (ref, path) => run(["show", `${ref}:${path}`]), base);
  if (scope === "engine" && !whole) return { files: [], whole, timingFiles: [] };
  // Every file HEAD tracks exists in it, so the whole tree skips the per-file existence check.
  const candidates = whole
    ? changedLintableFiles(run(["ls-tree", "-r", "--name-only", "HEAD"]), () => true)
    : changedLintableFiles(changedNames, exists);
  const timingFiles =
    scope === "engine"
      ? []
      : changedLintableFiles(changedNames, exists).filter(
          (path) => path.startsWith("packages/keiko-ui/") && isNamedTestFile(path),
        );
  return { files: candidates.filter((file) => analysed(file)), whole, timingFiles };
}

function verdictFor(findings, fileCount, whole) {
  if (findings.length === 0) {
    const scope = whole
      ? `the rule engine changed, so all ${String(fileCount)} source file(s) were checked`
      : `${String(fileCount)} changed file(s)`;
    return {
      failures: [],
      ok: true,
      summary: `sonar-rules: PASS — ${scope}, no SonarCloud rule violations.`,
    };
  }
  return {
    failures: [
      ...findings.map(
        (finding) =>
          `sonar-rules: FAIL - ${finding.path}:${String(finding.line)} ${finding.rule} — ${finding.message}`,
      ),
      whole
        ? `sonar-rules: ${String(findings.length)} violation(s) the changed rule engine reports; repair them in this change.`
        : `sonar-rules: ${String(findings.length)} violation(s) SonarCloud would report on new code.`,
    ],
    ok: false,
  };
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const verdict = await evaluate({ argv, env });
  if (verdict.summary !== undefined) console.log(verdict.summary);
  for (const failure of verdict.failures) console.error(failure);
  if (!verdict.ok) process.exit(1);
}

export function existsInTree(path) {
  try {
    git(["cat-file", "-e", `HEAD:${path}`]);
    return true;
  } catch {
    return false;
  }
}

// One analysis group's type-aware programs can need more than Node's default heap on a hosted
// runner (#4562), so the parent and every group process run with this heap. The script
// raises its own heap instead of its npm script line, which design evidence pins byte for byte.
// A whole-tree group peaked at 7.8 GB on a workstation, close to the former 8 GB (#4667). The
// groups run one after another, so one process at a time holds this heap on the 16 GB runner, as
// each Repository lint shard uses the same 12 GB.
export const SONAR_RULES_HEAP_MB = 12288;

export function needsLargerHeap(heapLimitBytes = getHeapStatistics().heap_size_limit) {
  return heapLimitBytes < SONAR_RULES_HEAP_MB * 1024 * 1024 * 0.9;
}

export const SONAR_RULES_HEAP_RERUN_ENV = "KEIKO_SONAR_RULES_HEAP_RERUN";

export function shouldRerunWithLargerHeap(
  env = process.env,
  heapLimitBytes = getHeapStatistics().heap_size_limit,
) {
  return env[SONAR_RULES_HEAP_RERUN_ENV] !== "1" && needsLargerHeap(heapLimitBytes);
}

// The re-run is marked in the child's environment, so a child that still reports a small heap
// limit runs the analysis instead of re-executing itself forever.
export function rerunWithLargerHeap(
  script,
  argv,
  {
    spawn = spawnSync,
    exit = process.exit,
    env = process.env,
    write = (line) => process.stderr.write(line),
  } = {},
) {
  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${String(SONAR_RULES_HEAP_MB)}`, script, ...argv],
    { stdio: "inherit", env: { ...env, [SONAR_RULES_HEAP_RERUN_ENV]: "1" } },
  );
  if (child.error !== undefined) throw child.error;
  if (child.status === null) {
    write(`check-sonar-rules: the analysis process ended by signal ${String(child.signal)}\n`);
    exit(1);
    return;
  }
  exit(child.status);
}

const invokedPath = process.argv[1] === undefined ? undefined : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
  if (process.env[SONAR_RULES_GROUP_ENV] === "1") await lintGroupMain();
  else if (shouldRerunWithLargerHeap()) rerunWithLargerHeap(invokedPath, process.argv.slice(2));
  else await main();
}
