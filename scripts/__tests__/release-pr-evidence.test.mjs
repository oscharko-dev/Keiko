import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  isReleasePullRequest,
  RELEASE_PR_CHECKS,
  runReleasePrEvidence,
} from "../check-release-pr-evidence.mjs";

// Coverage is derived from workflow text: a pull-request workflow counts even when a `paths:` filter
// or an `if:` narrows when it runs. A job whose `if:` can never hold on a pull request does not
// count, and composite actions and reusable workflows are not followed.
const root = resolve(import.meta.dirname, "..", "..");
const workflowsDir = join(root, ".github", "workflows");
const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
const BASE = "a".repeat(40);

// Release-path steps that build or package but judge nothing; everything else there is a check.
const RELEASE_BUILD_STEPS = new Set([
  "build",
  "build:packages",
  "build:ui",
  "clean",
  "prepack",
  "prepare:bin",
  "provision:ripgrep",
  "prune:package-build-artifacts",
  "prune:package-native-optionals",
  "release:publish",
]);

// Release-path spellings of a check that pull requests already run under its plain name. The
// `--publish` flag is inert (`check-release-impact.mjs` runCli), so the alias is the same check.
const RELEASE_ALIASES = Object.freeze({ "check:release-impact:publish": "check:release-impact" });

function withoutComments(text) {
  return text
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
}

function npmRuns(text) {
  return [...withoutComments(text).matchAll(/npm run (?:--silent )?([\w:.-]+)/gu)].map(
    (match) => match[1],
  );
}

/** The parts of an expression that `operator` joins outside any parentheses. */
function splitTopLevel(expression, operator) {
  const parts = [""];
  let depth = 0;
  for (const token of expression.split(/(\(|\)|&&|\|\|)/u)) {
    if (token === "(") depth += 1;
    if (token === ")") depth -= 1;
    if (depth === 0 && token === operator) parts.push("");
    else parts[parts.length - 1] += token;
  }
  return parts.map((part) => part.trim());
}

/** A pull request has no dispatch event and no input, so such a term can never hold on one. */
function needsDispatch(term) {
  if (term.startsWith("(") && term.endsWith(")")) return neverOnPullRequest(term.slice(1, -1));
  if (term === "github.event_name == 'workflow_dispatch'") return true;
  if (term === "github.event_name != 'pull_request'") return true;
  if (/^inputs\.[\w-]+(?: != '')?$/u.test(term)) return true;
  // A missing input is null, which GitHub compares as the number 0. So it equals every literal
  // that reads as 0, such as '', ' ' or '0x0', and no other.
  const literal = /^inputs\.[\w-]+ == '([^']*)'$/u.exec(term)?.[1];
  return literal !== undefined && Number(literal) !== 0;
}

/** A job that no pull request can start proves nothing about one. */
function neverOnPullRequest(condition) {
  const expression = condition
    .replace(/^\s*\$\{\{|\}\}\s*$/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return splitTopLevel(expression, "||").every((alternative) =>
    splitTopLevel(alternative, "&&").some(needsDispatch),
  );
}

function jobRuns(jobs) {
  return jobs.flatMap((job) => (job.steps ?? []).map((step) => withoutComments(step.run ?? "")));
}

function workflowRuns(file) {
  const workflow = parse(readFileSync(join(workflowsDir, file), "utf8"));
  const jobs = Object.values(workflow.jobs ?? {});
  const runs = jobRuns(jobs);
  const pullRequestRuns = jobRuns(jobs.filter((job) => !neverOnPullRequest(String(job.if ?? ""))));
  const on = workflow.on ?? workflow[true] ?? {};
  const triggers = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on);
  return { runs, pullRequestRuns, pullRequest: triggers.includes("pull_request") };
}

/** A gate runner (`node scripts/check-activity-log.mjs`) runs npm scripts by `script: "<name>"`. */
function runnerScripts(command) {
  const runner = /^node (scripts\/[\w./-]+\.mjs)\b/u.exec(command.trim())?.[1];
  if (runner === undefined) return [];
  const source = readFileSync(join(root, runner), "utf8");
  return [...source.matchAll(/\bscript: "([\w:.-]+)"/gu)].map((match) => match[1]);
}

/** Every npm script a pull-request workflow runs, directly, by its command, or through another. */
function pullRequestCoveredScripts() {
  const texts = readdirSync(workflowsDir)
    .filter((file) => /\.ya?ml$/u.test(file))
    .map(workflowRuns)
    .filter((workflow) => workflow.pullRequest)
    .flatMap((workflow) => workflow.pullRequestRuns);
  const lines = texts.flatMap((text) => text.split("\n").map((line) => line.trim()));
  const covered = new Set(texts.flatMap(npmRuns));
  // A script also runs when a step invokes its command directly, with or without extra arguments.
  for (const [name, command] of Object.entries(scripts)) {
    if (lines.some((line) => line === command || line.startsWith(`${command} `))) covered.add(name);
  }
  for (const line of lines) for (const name of runnerScripts(line)) covered.add(name);
  const pending = [...covered];
  while (pending.length > 0) {
    const command = scripts[pending.pop()] ?? "";
    for (const inner of [...npmRuns(command), ...runnerScripts(command)]) {
      if (!covered.has(inner)) {
        covered.add(inner);
        pending.push(inner);
      }
    }
  }
  return covered;
}

/** Every npm script the release path runs: release.yml steps and the prepack chains they start. */
function releasePathScripts() {
  const direct = workflowRuns("release.yml").runs.flatMap(npmRuns);
  const all = new Set(direct);
  for (const chain of ["prepack", "prepublishOnly"]) {
    for (const name of npmRuns(scripts[chain])) all.add(name);
  }
  return all;
}

describe("release-only checks are judged on the release-cut pull request", () => {
  it.each([
    "github.event_name == 'workflow_dispatch' && inputs.published_install",
    "${{ !cancelled() && github.event_name == 'workflow_dispatch' && inputs.x == 'y' }}",
    "${{ github.event_name == 'workflow_dispatch' && needs.stage.result == 'success' }}",
    "${{ (inputs.qualify || inputs.candidate) && !inputs.calibrate }}",
    "inputs.profile == 'all'",
    "inputs.customer-candidate != ''",
    "inputs.release == '2024-release'",
    "github.event_name != 'pull_request'",
  ])("does not count a job that only a dispatch starts: %s", (condition) => {
    expect(neverOnPullRequest(condition)).toBe(true);
  });

  it.each([
    "",
    "${{ !inputs.qualify && !inputs.calibrate }}",
    "github.event_name == 'workflow_dispatch' && inputs.x || github.event_name == 'pull_request'",
    "${{ inputs.x || !cancelled() }}",
    "${{ !(inputs.x && inputs.y) }}",
    "inputs.x == ''",
    "inputs.x == '0'",
    "inputs.x == '0x0'",
    "startsWith(github.head_ref, 'release/')",
  ])("still counts a job that a pull request can start: %s", (condition) => {
    expect(neverOnPullRequest(condition)).toBe(false);
  });

  it("lists exactly the release-path checks no pull-request workflow runs", () => {
    const covered = pullRequestCoveredScripts();
    for (const [alias, name] of Object.entries(RELEASE_ALIASES)) {
      expect(scripts[alias], alias).toBe(`${scripts[name]} --publish`);
      if (covered.has(name)) covered.add(alias);
    }
    const releaseOnly = [...releasePathScripts()]
      .filter((name) => !RELEASE_BUILD_STEPS.has(name) && !covered.has(name))
      .sort();
    // A new check added to `prepack` or release.yml that no pull request runs fails here until it
    // joins RELEASE_PR_CHECKS (or a pull-request workflow), so it can never first fail at a tag.
    expect(releaseOnly).toEqual([...RELEASE_PR_CHECKS].sort());
    expect(releaseOnly.length).toBeGreaterThan(0);
  });

  it("names only existing npm scripts", () => {
    for (const name of RELEASE_PR_CHECKS) expect(scripts[name], name).toBeTypeOf("string");
  });

  it("runs on every pull request in the ui job, bound to the base commit", () => {
    const ui = parse(readFileSync(join(workflowsDir, "ci.yml"), "utf8")).jobs.ui;
    const step = ui.steps.find(
      (candidate) => candidate.run === "node scripts/check-release-pr-evidence.mjs",
    );
    expect(step).toEqual({
      name: "Release-only checks (blocking on the release-cut pull request)",
      if: "${{ github.event_name == 'pull_request' }}",
      env: { KEIKO_PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}" },
      run: "node scripts/check-release-pr-evidence.mjs",
    });
    const checkout = ui.steps.find((candidate) => candidate.uses?.startsWith("actions/checkout@"));
    expect(checkout.with["fetch-depth"]).toBe(0);
    const build = ui.steps.findIndex((candidate) => candidate.run === "npm run build:packages");
    expect(build).toBeGreaterThan(-1);
    expect(build).toBeLessThan(ui.steps.indexOf(step));
  });
});

describe("isReleasePullRequest", () => {
  const manifest = (version) => JSON.stringify(version === undefined ? {} : { version });

  it("is a release exactly when the root version changes", () => {
    expect(isReleasePullRequest(manifest("1.5.19"), manifest("1.6.0"))).toBe(true);
    expect(isReleasePullRequest(manifest("1.6.0"), manifest("1.6.0"))).toBe(false);
    expect(isReleasePullRequest(manifest(undefined), manifest("1.6.0"))).toBe(true);
  });

  it("refuses a head manifest without a version", () => {
    expect(() => isReleasePullRequest(manifest("1.6.0"), manifest(undefined))).toThrow(
      "the head package.json has no version",
    );
  });

  it("refuses malformed JSON", () => {
    expect(() => isReleasePullRequest("{", manifest("1.6.0"))).toThrow();
  });
});

describe("runReleasePrEvidence", () => {
  function run({ base = "1.5.19", head = "1.5.19", failing = [], sha = BASE } = {}) {
    const lines = [];
    const ran = [];
    const code = runReleasePrEvidence(
      { KEIKO_PR_BASE_SHA: sha },
      {
        log: (line) => lines.push(line),
        readBaseManifest: (received) => {
          expect(received).toBe(sha);
          return JSON.stringify({ version: base });
        },
        readHeadManifest: () => JSON.stringify({ version: head }),
        runCheck: (name) => {
          ran.push(name);
          return !failing.includes(name);
        },
      },
    );
    return { code, lines, ran };
  }

  it("passes when every release-only check holds, on any pull request", () => {
    for (const head of ["1.5.19", "1.6.0"]) {
      const result = run({ head });
      expect(result.code).toBe(0);
      expect(result.ran).toEqual([...RELEASE_PR_CHECKS]);
      expect(result.lines).toEqual(["release-pr-evidence: PASS - 4 release-only checks hold."]);
    }
  });

  it("fails the release-cut pull request exactly as the release would", () => {
    const result = run({ head: "1.6.0", failing: ["check:perf-evidence:editor"] });
    expect(result.code).toBe(1);
    expect(result.ran).toEqual([...RELEASE_PR_CHECKS]);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatch(
      /^::error::release-pr-evidence: the release would fail on: check:perf-evidence:editor\. /u,
    );
    expect(result.lines[0]).toContain("npm run perf:evidence:regen");
  });

  it("only warns on an ordinary pull request", () => {
    const failing = ["check:tool-catalog-performance", "check:perf-evidence:workspace"];
    const result = run({ failing });
    expect(result.code).toBe(0);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]).toMatch(
      /^::warning::release-pr-evidence: the next release pull request will fail on: check:tool-catalog-performance, check:perf-evidence:workspace\. /u,
    );
  });

  it.each(["", "main", "A".repeat(40), "a".repeat(39), `${"a".repeat(40)}\n`])(
    "refuses a base reference that is not a 40-hex commit: %j",
    (sha) => {
      const lines = [];
      const code = runReleasePrEvidence(
        { KEIKO_PR_BASE_SHA: sha },
        {
          log: (line) => lines.push(line),
          readBaseManifest: () => {
            throw new Error("must not read");
          },
          runCheck: () => {
            throw new Error("must not run");
          },
        },
      );
      expect(code).toBe(2);
      expect(lines).toEqual([
        "::error::release-pr-evidence: KEIKO_PR_BASE_SHA must be the 40-hex base commit",
      ]);
    },
  );

  it("refuses a missing base reference", () => {
    expect(runReleasePrEvidence({}, { log: () => undefined })).toBe(2);
  });
});
