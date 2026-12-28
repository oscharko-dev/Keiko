import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import {
  runNpmCheck,
  isReleasePullRequest,
  RELEASE_PR_CHECKS,
  runReleasePrEvidence,
} from "../check-release-pr-evidence.mjs";

// Coverage is derived from workflow text: a pull-request workflow counts even when a `paths:` filter
// or an `if:` narrows when it runs, and composite actions and reusable workflows are not followed.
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
// release-impact catalog validation runs in both modes. The search-quality check added by
// `--publish` has its release PR twin in check-release-pr-evidence.mjs.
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

function workflowRuns(file) {
  const workflow = parse(readFileSync(join(workflowsDir, file), "utf8"));
  // Scoped readers run only for data changes. A version cut cannot qualify for that plan.
  const runs = Object.entries(workflow.jobs ?? {})
    .filter(([name]) => file !== "ci.yml" || name !== "measurement-records")
    .flatMap(([, job]) => (job.steps ?? []).map((step) => withoutComments(step.run ?? "")));
  const on = workflow.on ?? workflow[true] ?? {};
  const triggers = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on);
  return { runs, pullRequest: triggers.includes("pull_request") };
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
    // portable-assets.yml builds on a release pull request only and no pull request requires it
    // (ADR-0178 D10), so it never counts as what a pull request proves.
    .filter((file) => /\.ya?ml$/u.test(file) && file !== "portable-assets.yml")
    .map(workflowRuns)
    .filter((workflow) => workflow.pullRequest)
    .flatMap((workflow) => workflow.runs);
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
      env: {
        KEIKO_PR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
        GITHUB_TOKEN: "${{ github.token }}",
      },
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

describe("OpenCode release evidence", () => {
  const approvals = (version) =>
    JSON.stringify({ sidecarRuntimes: [{ name: "opencode-compatible", upstream: { version } }] });
  it.each([
    ["2.6.1", "2.6.7", 1],
    ["2.6.7", "2.6.7", 0],
    ["2.6.7", "2.6.2", 1],
  ])("checks the selected upstream %s to %s before the cut", (base, head, expected) => {
    const log = vi.fn();
    const args = [];
    const code = runReleasePrEvidence(
      { KEIKO_PR_BASE_SHA: BASE },
      {
        log,
        readBaseManifest: () => manifestSame,
        readHeadManifest: () => manifestSame,
        readBaseApproval: () => approvals(base),
        readHeadApproval: () => approvals(head),
        readBaseEvidenceDigest: () => "a".repeat(64),
        readRuntimeEvidence: () => ({
          environment: { runtimeVersion: head },
          documentSha256: "b".repeat(64),
        }),
        runCheck: (name) => {
          args.push(name);
          return name !== "check:perf-evidence:coding-runtime";
        },
      },
    );
    expect(args).toEqual(RELEASE_PR_CHECKS);
    expect(code).toBe(expected);
  });
  it("rejects a payload-only approval move with stale runtime evidence", () => {
    const io = {
      log: vi.fn(),
      readBaseManifest: () => manifestSame,
      readHeadManifest: () => manifestSame,
      readBaseApproval: () => approvals("2.6.7"),
      readHeadApproval: () => approvals("2.6.7").replace('"upstream"', '"managed":true,"upstream"'),
      readBaseEvidenceDigest: () => "a".repeat(64),
      readRuntimeEvidence: () => ({ environment: { runtimeVersion: "2.6.7" } }),
      runCheck: () => true,
    };
    expect(runReleasePrEvidence({ KEIKO_PR_BASE_SHA: BASE }, io)).toBe(1);
  });
  it("refuses an unchanged receipt on a platform pin move even if its version already matches", () => {
    const io = {
      log: vi.fn(),
      readBaseManifest: () => manifestSame,
      readHeadManifest: () => readFileSync(join(root, "package.json"), "utf8"),
      readBaseApproval: () => approvals("2.6.7"),
      readHeadApproval: () => approvals("2.6.7"),
      readBaseEvidenceDigest: () => "a".repeat(64),
      readRuntimeEvidence: () => ({
        environment: { runtimeVersion: "2.6.7" },
        documentSha256: "a".repeat(64),
      }),
      runCheck: () => true,
    };
    expect(
      runReleasePrEvidence(
        { KEIKO_PR_BASE_SHA: BASE },
        {
          ...io,
          readHeadManifest: () =>
            JSON.stringify({ ...JSON.parse(io.readHeadManifest()), version: "1.0.0" }),
        },
      ),
    ).toBe(1);
  });
  it("requests strict source freshness through npm and fails closed if approvals cannot be read", () => {
    const spawn = vi.fn(() => ({ status: 0 }));
    expect(
      runNpmCheck("check:perf-evidence:coding-runtime", {
        npm: () => ({ command: "npm", args: [] }),
        spawn,
        strict: true,
      }),
    ).toBe(true);
    expect(spawn.mock.calls[0][1].slice(-2)).toEqual(["--", "--enforce-source-freshness"]);
    expect(
      runReleasePrEvidence(
        { KEIKO_PR_BASE_SHA: BASE },
        {
          log: vi.fn(),
          readBaseManifest: () => manifestSame,
          readHeadManifest: () => manifestSame,
          readHeadApproval: () => approvals("2.6.7"),
          readBaseApproval: () => "{",
          runCheck: () => true,
        },
      ),
    ).toBe(1);
  });
  const manifestSame = '{"version":"1.0.0"}';
  it("requires a fresh positive ruling even on a pin-only change", () => {
    const io = {
      log: vi.fn(),
      readBaseManifest: () => manifestSame,
      readHeadManifest: () =>
        JSON.stringify({
          version: "1.0.0",
          optionalDependencies: JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
            .optionalDependencies,
        }),
      readBaseApproval: () => approvals("2.6.7"),
      readHeadApproval: () => approvals("2.6.7"),
      readBaseEvidenceDigest: () => "a".repeat(64),
      readRuntimeEvidence: () => ({
        environment: { runtimeVersion: "2.6.7" },
        documentSha256: "b".repeat(64),
      }),
      runCheck: (name, strict) => name !== "check:perf-evidence:coding-runtime" || !strict,
    };
    expect(runReleasePrEvidence({ KEIKO_PR_BASE_SHA: BASE }, io)).toBe(1);
  });
  it("refuses even a well formed prior measurement on another OpenCode", () => {
    const io = {
      log: vi.fn(),
      readBaseManifest: () => manifestSame,
      readHeadManifest: () => manifestSame,
      readBaseApproval: () => approvals("2.6.1"),
      readHeadApproval: () => approvals("2.6.7"),
      readBaseEvidenceDigest: () => "a".repeat(64),
      readRuntimeEvidence: () => ({ environment: { runtimeVersion: "2.6.1" } }),
      runCheck: () => true,
    };
    expect(runReleasePrEvidence({ KEIKO_PR_BASE_SHA: BASE }, io)).toBe(1);
    expect(
      runReleasePrEvidence(
        { KEIKO_PR_BASE_SHA: BASE },
        {
          ...io,
          readBaseEvidenceDigest: () => "a".repeat(64),
          readRuntimeEvidence: () => ({
            environment: { runtimeVersion: "2.6.7" },
            documentSha256: "b".repeat(64),
          }),
        },
      ),
    ).toBe(0);
  });
});
const unchangedApproval = () => readFileSync(join(root, "portable-runtime-approvals.json"), "utf8");

describe("runReleasePrEvidence", () => {
  function run({ base = "1.5.19", head = "1.5.19", failing = [], sha = BASE } = {}) {
    const lines = [];
    const ran = [];
    const code = runReleasePrEvidence(
      { KEIKO_PR_BASE_SHA: sha },
      {
        log: (line) => lines.push(line),
        readBaseApproval: unchangedApproval,
        readBaseManifest: (received) => {
          expect(received).toBe(sha);
          return JSON.stringify({ version: base });
        },
        readHeadManifest: () => JSON.stringify({ version: head }),
        runSearch: () => true,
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

  it.each([{ status: 1 }, { status: null }])(
    "names both the search gate and a failed release check of a release (%j)",
    (search) => {
      const lines = [];
      const code = runReleasePrEvidence(
        { KEIKO_PR_BASE_SHA: "a".repeat(40) },
        {
          log: (line) => lines.push(line),
          readBaseApproval: unchangedApproval,
          readBaseManifest: () => '{"version":"1.0.0"}',
          readHeadManifest: () => '{"version":"1.1.0"}',
          runCheck: (name) => name !== "check:perf-evidence:editor",
          spawn: () => search,
        },
      );
      expect(code).toBe(1);
      expect(lines.join("\n")).toContain("search-quality result");
      expect(lines.join("\n")).toContain("check:perf-evidence:editor");
    },
  );

  it("blocks a release on the search gate alone", () => {
    const lines = [];
    const code = runReleasePrEvidence(
      { KEIKO_PR_BASE_SHA: "a".repeat(40) },
      {
        log: (line) => lines.push(line),
        readBaseApproval: unchangedApproval,
        readBaseManifest: () => '{"version":"1.0.0"}',
        readHeadManifest: () => '{"version":"1.1.0"}',
        runCheck: () => true,
        runSearch: () => false,
      },
    );
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
  });

  it("refuses a missing base reference", () => {
    expect(runReleasePrEvidence({}, { log: () => undefined })).toBe(2);
  });
});

describe("the start of one release-only check", () => {
  it("runs npm as the host invokes it, never a name the shell would have to resolve", () => {
    const spawned = [];
    const spawn = (command, args) => (spawned.push([command, ...args]), { status: 1 });
    const npm = () => ({ command: "/node", args: ["/npm/bin/npm-cli.js"] });
    expect(runNpmCheck("check:x", { spawn, npm })).toBe(false);
    expect(spawned).toEqual([["/node", "/npm/bin/npm-cli.js", "run", "--silent", "check:x"]]);
    expect(runNpmCheck("check:x", { spawn: () => ({ status: 0 }), npm })).toBe(true);
  });

  it("starts every release-only check through npm unless the caller brings its own", () => {
    const started = [];
    const spawn = (_command, args) => (started.push(args.at(-1)), { status: 1 });
    const lines = [];
    runReleasePrEvidence(
      { KEIKO_PR_BASE_SHA: "a".repeat(40) },
      {
        spawn,
        log: (line) => lines.push(line),
        readBaseApproval: unchangedApproval,
        readBaseManifest: () => '{"version":"1.0.0"}',
        readHeadManifest: () => '{"version":"1.0.0"}',
      },
    );
    expect(started.length).toBeGreaterThan(1);
    expect(lines.join("\n")).toContain(started.join(", "));
  });
});
