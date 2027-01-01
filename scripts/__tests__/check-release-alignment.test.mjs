// Regression coverage for the release-alignment gate (issue #3252): version, tag, GitHub Latest
// release, npm `latest`, and the `npm-publish` deployment record must never diverge silently.
// This gate is BRAND NEW — nothing before it read all five sources together, which is exactly how
// the 0.3.12-0.3.15 governed-container publishes went unnoticed (they promoted npm `latest`
// without ever touching the Deployments panel). There is no meaningful "before" state to pin
// against; every scenario below proves the new checker classifies its case correctly.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { URLSearchParams } from "node:url";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  checkReleaseAlignment,
  declaredReleaseLine,
  declaredSkippedVersions,
  printAlignmentReport,
  releaseAlignmentExitCode,
  runReleaseAlignment,
} from "../check-release-alignment.mjs";

const REPOSITORY = "oscharko-dev/Keiko";
const PACKAGE_NAME = "@oscharko-dev/keiko";
const REGISTRY = "https://registry.npmjs.org/";

function ok(stdout) {
  return { status: 0, stdout };
}

function failed(stderr = "boom") {
  return { status: 1, stderr, stdout: "" };
}

// Captures the argv each call was made with, on the returned function itself, so a test can
// assert the exact command shape rather than only the canned response — a fixture that ignores
// its own `args` parameter cannot notice a regression that drops `--registry` (silently falling
// back to the public registry) or corrupts the `git tag --list` invocation (AGENTS.md section 7's
// fixture rule: a fixture must be able to fail when the production call it stands in for breaks).
function npmDistTags(latest) {
  const runNpm = (args) => {
    runNpm.calls.push(args);
    return ok(JSON.stringify({ beta: "0.0.0-beta.1", latest }));
  };
  runNpm.calls = [];
  return runNpm;
}

function gitTags(tags) {
  const runGit = (args) => {
    runGit.calls.push(args);
    return ok(tags.map((tag) => `${tag}\n`).join(""));
  };
  runGit.calls = [];
  return runGit;
}

function ghFor({ deploymentRef, latestReleaseTag }) {
  return (args) => {
    const path = args[1];
    if (path.includes("/releases/latest")) {
      return latestReleaseTag === undefined
        ? failed()
        : ok(JSON.stringify({ tag_name: latestReleaseTag }));
    }
    if (path.includes("/deployments")) {
      return deploymentRef === undefined ? ok("[]") : ok(JSON.stringify([{ ref: deploymentRef }]));
    }
    throw new Error(`unexpected gh call: ${JSON.stringify(args)}`);
  };
}

function alignedSeams(overrides = {}) {
  return {
    checkoutVersion: "0.3.15",
    packageName: PACKAGE_NAME,
    registry: REGISTRY,
    repository: REPOSITORY,
    runGh: ghFor({ deploymentRef: "v0.3.15", latestReleaseTag: "v0.3.15" }),
    runGit: gitTags(["v0.3.14", "v0.3.15"]),
    runNpm: npmDistTags("0.3.15"),
    readReleaseLine: () => undefined,
    ...overrides,
  };
}

// Collects every message passed to a `log`/`logError` seam, in call order, on the returned
// function itself — the same "capture on the function object" shape as the `runNpm`/`runGit`
// seams above, so printAlignmentReport tests can assert the exact rendered lines.
function collector() {
  const messages = [];
  const record = (message) => {
    messages.push(message);
  };
  record.messages = messages;
  return record;
}

describe("checkReleaseAlignment", () => {
  it("passes when version, tag, GitHub Latest, npm latest, and the deployment record all agree", () => {
    const result = checkReleaseAlignment(alignedSeams());
    expect(result.aligned).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.rows).toEqual([
      { source: "checkout version", value: "0.3.15" },
      { source: "npm latest dist-tag", value: "0.3.15" },
      { source: "newest tag", value: "v0.3.15" },
      { source: "GitHub Latest release", value: "v0.3.15" },
      { source: "newest npm-publish deployment", value: "v0.3.15" },
    ]);
  });

  it("reads npm dist-tags scoped to the configured registry and lists tags by the v* pattern", () => {
    // Pins the exact command shape, not only the canned response: a regression that drops
    // `--registry` (silently falling back to the public registry instead of the configured
    // KEIKO_REGISTRY_URL) or corrupts `git tag --list` must fail here, not just return whatever
    // the fixture was told to return regardless of what was asked.
    const runNpm = npmDistTags("0.3.15");
    const runGit = gitTags(["v0.3.14", "v0.3.15"]);
    checkReleaseAlignment(alignedSeams({ runNpm, runGit }));
    // `--prefer-online` was added after the v1.0.2 publish incident: without it, the CDN edge
    // cache (max-age=300) returned the pre-publish packument for up to five minutes after our own
    // `npm publish`, so the in-job alignment check saw the previous `latest` and failed the job
    // despite the publish itself succeeding.
    expect(runNpm.calls).toEqual([
      ["view", PACKAGE_NAME, "dist-tags", "--json", "--prefer-online", "--registry", REGISTRY],
    ]);
    expect(runGit.calls).toEqual([["tag", "--list", "v*"]]);
  });

  it("passes when the checkout is exactly one patch ahead of npm latest (release cut pending)", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ checkoutVersion: "0.3.16", runGit: gitTags(["v0.3.14", "v0.3.15"]) }),
    );
    expect(result.aligned).toBe(true);
  });

  it("passes when the checkout is exactly one minor ahead of npm latest (release cut pending)", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ checkoutVersion: "0.4.0", runGit: gitTags(["v0.3.15"]) }),
    );
    expect(result.aligned).toBe(true);
  });

  it("fails when the tag matching npm latest does not exist", () => {
    const result = checkReleaseAlignment(alignedSeams({ runGit: gitTags(["v0.3.14"]) }));
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain("tag v0.3.15 does not exist (npm latest is 0.3.15).");
  });

  it("fails when the GitHub Latest release names a different tag", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ runGh: ghFor({ deploymentRef: "v0.3.15", latestReleaseTag: "v0.3.14" }) }),
    );
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain("GitHub Latest release is v0.3.14, expected v0.3.15.");
  });

  it("fails on a stale deployment record — the real 0.3.12-0.3.15 incident shape", () => {
    // The Deployments panel kept showing v0.3.11 while npm latest was already 0.3.15: the
    // governed-container publish path promoted npm without ever touching GitHub deployments.
    const result = checkReleaseAlignment(
      alignedSeams({
        checkoutVersion: "0.3.15",
        runGh: ghFor({ deploymentRef: "v0.3.11", latestReleaseTag: "v0.3.15" }),
        runGit: gitTags(["v0.3.11", "v0.3.12", "v0.3.13", "v0.3.14", "v0.3.15"]),
      }),
    );
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain(
      "newest npm-publish deployment ref is v0.3.11, expected v0.3.15 (stale deployment record).",
    );
  });

  it("fails when the checkout is more than one step ahead of npm latest", () => {
    const result = checkReleaseAlignment(alignedSeams({ checkoutVersion: "0.3.17" }));
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain(
      "checkout version 0.3.17 diverges from npm latest 0.3.15 " +
        "(must equal it, be exactly one patch/minor release ahead, or be the major release its " +
        "line declares).",
    );
  });

  it("fails when the checkout is a major version ahead of npm latest", () => {
    const result = checkReleaseAlignment(alignedSeams({ checkoutVersion: "1.0.0" }));
    expect(result.aligned).toBe(false);
    expect(result.failures.some((failure) => failure.includes("diverges from npm latest"))).toBe(
      true,
    );
  });

  // The counterpart to the pin above: the incident this gate exists for was a SILENT divergence,
  // and an announced major line is the opposite of silent. `release.yml`'s RELEASE_BASE_BRANCH is
  // that announcement, and check:release-required-workflows already pins portable-assets.yml to
  // the same value, so one declaration governs both lanes.
  it("passes when the major step is the release line the repository declares", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ checkoutVersion: "1.0.0", readReleaseLine: () => "1.0" }),
    );
    expect(result.aligned).toBe(true);
    expect(result.failures).toEqual([]);
  });

  it("still fails a declared line that does not match the checkout's own major", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ checkoutVersion: "2.0.0", readReleaseLine: () => "1.0" }),
    );
    expect(result.aligned).toBe(false);
    expect(result.failures.some((failure) => failure.includes("diverges from npm latest"))).toBe(
      true,
    );
  });

  it("fails when the checkout is behind npm latest", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ checkoutVersion: "0.3.14", runGit: gitTags(["v0.3.14", "v0.3.15"]) }),
    );
    expect(result.aligned).toBe(false);
    expect(result.failures.some((failure) => failure.includes("diverges from npm latest"))).toBe(
      true,
    );
  });

  it("treats an unreadable npm latest dist-tag as a divergence, not a pass", () => {
    const result = checkReleaseAlignment(alignedSeams({ runNpm: () => failed() }));
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain("npm latest dist-tag could not be read.");
    expect(result.rows).toContainEqual({ source: "npm latest dist-tag", value: "UNREADABLE" });
  });

  it("treats an unreadable git tag list as a divergence", () => {
    const result = checkReleaseAlignment(alignedSeams({ runGit: () => failed() }));
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain("tag list could not be read.");
    expect(result.rows).toContainEqual({ source: "newest tag", value: "UNREADABLE" });
  });

  it("treats an unreadable GitHub Latest release as a divergence", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ runGh: ghFor({ deploymentRef: "v0.3.15", latestReleaseTag: undefined }) }),
    );
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain("GitHub Latest release could not be read.");
  });

  it("treats a missing npm-publish deployment as a divergence the sources did answer", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ runGh: ghFor({ deploymentRef: undefined, latestReleaseTag: "v0.3.15" }) }),
    );
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain("no npm-publish deployment exists.");
    expect(result.rows).toContainEqual({
      source: "newest npm-publish deployment",
      value: "(none)",
    });
    expect(result.unanswered).toEqual([]);
  });

  it("fails when a newer tag already exists even though every other source still agrees on npm latest", () => {
    // Every source (checkout, npm latest, GitHub Latest, deployment record) agrees on 0.3.15,
    // but a stray/premature v0.4.0 tag already exists. `tags.includes(expectedTag)` alone would
    // pass this — the gate must compare the NEWEST tag against npm latest, not merely check that
    // the expected tag exists somewhere in the list.
    const result = checkReleaseAlignment(
      alignedSeams({ runGit: gitTags(["v0.3.14", "v0.3.15", "v0.4.0"]) }),
    );
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain(
      "newest tag is v0.4.0, expected v0.3.15 (a newer tag already exists).",
    );
  });

  it("names every simultaneously-unreadable source, not only npm latest", () => {
    // Before this fix, evaluateAgainstLatest only ran when npm latest itself was readable, so an
    // npm outage masked a concurrently-broken GitHub Latest release read from `failures` even
    // though `rows` already showed both as UNREADABLE.
    const result = checkReleaseAlignment(
      alignedSeams({
        runGh: ghFor({ deploymentRef: "v0.3.15", latestReleaseTag: undefined }),
        runNpm: () => failed(),
      }),
    );
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain("npm latest dist-tag could not be read.");
    expect(result.failures).toContain("GitHub Latest release could not be read.");
  });

  it("network/tool errors on a seam are treated the same as a non-zero status", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ runNpm: () => ({ error: new Error("spawn npm ENOENT") }) }),
    );
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain("npm latest dist-tag could not be read.");
  });

  it("treats a non-string checkout version as unparseable, not a crash", () => {
    // parseVersion's `typeof text === "string"` guard only takes its "not a string" branch when
    // the checkout version itself is malformed — package.json normally guarantees a string, but
    // this gate must fail closed rather than throw if that ever isn't true.
    const result = checkReleaseAlignment(alignedSeams({ checkoutVersion: undefined }));
    expect(result.aligned).toBe(false);
    expect(result.rows[0]).toEqual({ source: "checkout version", value: undefined });
    expect(result.failures).toContain(
      "checkout version undefined diverges from npm latest 0.3.15 " +
        "(must equal it, be exactly one patch/minor release ahead, or be the major release its " +
        "line declares).",
    );
  });

  it("treats an npm latest dist-tag that is not version-shaped as a parse failure", () => {
    // parseVersion's regex match can fail on a syntactically fine, non-empty string — e.g. a
    // dist-tag pointed at a codename instead of a semver string.
    const result = checkReleaseAlignment(alignedSeams({ runNpm: npmDistTags("canary") }));
    expect(result.aligned).toBe(false);
    expect(result.rows).toContainEqual({ source: "npm latest dist-tag", value: "canary" });
    expect(result.failures).toContain(
      "checkout version 0.3.15 diverges from npm latest canary " +
        "(must equal it, be exactly one patch/minor release ahead, or be the major release its " +
        "line declares).",
    );
  });

  it("treats npm dist-tags stdout that is empty/undefined as unreadable, not a thrown error", () => {
    // parsedJson's `result.stdout ?? ""` fallback feeds JSON.parse("") when a seam reports success
    // but produced no stdout at all; the catch block must turn that into "unreadable", not
    // propagate a SyntaxError out of the gate.
    const result = checkReleaseAlignment(alignedSeams({ runNpm: () => ({ status: 0 }) }));
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain("npm latest dist-tag could not be read.");
    expect(result.rows).toContainEqual({ source: "npm latest dist-tag", value: "UNREADABLE" });
  });

  it("treats a git tag list with no stdout at all as an empty tag list", () => {
    // readTags' `result.stdout ?? ""` fallback and the newest-tag "(none)" fallback both need a
    // case where the seam reports success but stdout is missing entirely.
    const result = checkReleaseAlignment(alignedSeams({ runGit: () => ({ status: 0 }) }));
    expect(result.aligned).toBe(false);
    expect(result.rows).toContainEqual({ source: "newest tag", value: "(none)" });
    expect(result.failures).toContain("tag v0.3.15 does not exist (npm latest is 0.3.15).");
  });

  it("treats a whitespace-only git tag list the same as an empty one", () => {
    const result = checkReleaseAlignment(alignedSeams({ runGit: () => ok("   \n  \n\t\n") }));
    expect(result.aligned).toBe(false);
    expect(result.rows).toContainEqual({ source: "newest tag", value: "(none)" });
    expect(result.failures).toContain("tag v0.3.15 does not exist (npm latest is 0.3.15).");
  });

  it("keeps the first-seen tag as newest when two tags parse to an equal version", () => {
    // The reduce's `cmp > 0 ? entry : best` only takes its "not strictly newer" branch when two
    // tags compare equal (or the later one is older) — every other fixture in this file has tags
    // in strictly ascending order, so a tie never exercises the `: best` side.
    const result = checkReleaseAlignment(alignedSeams({ runGit: gitTags(["v0.3.15", "0.3.15"]) }));
    expect(result.aligned).toBe(true);
    expect(result.rows).toContainEqual({ source: "newest tag", value: "v0.3.15" });
  });

  it("treats a non-array deployments payload as unreadable", () => {
    // `Array.isArray(parsed)` guards against `gh api .../deployments` ever answering with a JSON
    // object instead of a list — e.g. a GitHub error body that still parses as valid JSON.
    const runGh = (args) => {
      const path = args[1];
      if (path.includes("/releases/latest")) return ok(JSON.stringify({ tag_name: "v0.3.15" }));
      if (path.includes("/deployments")) return ok(JSON.stringify({ message: "not found" }));
      throw new Error(`unexpected gh call: ${JSON.stringify(args)}`);
    };
    const result = checkReleaseAlignment(alignedSeams({ runGh }));
    expect(result.aligned).toBe(false);
    expect(result.failures).toContain("no npm-publish deployment could be read.");
    expect(result.rows).toContainEqual({
      source: "newest npm-publish deployment",
      value: "UNREADABLE",
    });
  });
});

// The standing release-alignment lane files a public tracking issue for a divergence. A source that
// could not answer at all (a failed command, unparseable output) is not a divergence anyone can act
// on, so the CLI separates the two: 0 aligned, 1 diverged, 2 could not answer.
describe("releaseAlignmentExitCode", () => {
  it("exits 0 when every source agrees", () => {
    const result = checkReleaseAlignment(alignedSeams());
    expect(result.unanswered).toEqual([]);
    expect(releaseAlignmentExitCode(result)).toBe(0);
  });

  it("exits 1 for a divergence every source answered", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ runGh: ghFor({ deploymentRef: "v0.3.14", latestReleaseTag: "v0.3.15" }) }),
    );
    expect(result.unanswered).toEqual([]);
    expect(releaseAlignmentExitCode(result)).toBe(1);
  });

  it("exits 1 for a half-finished release: a newer tag exists that npm latest does not name", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ runGit: gitTags(["v0.3.15", "v1.0.0"]), checkoutVersion: "1.0.0" }),
    );
    expect(result.unanswered).toEqual([]);
    expect(releaseAlignmentExitCode(result)).toBe(1);
  });

  it.each([
    ["npm latest dist-tag", { runNpm: () => failed() }],
    ["npm latest dist-tag", { runNpm: () => ({ error: new Error("spawn npm ENOENT") }) }],
    ["npm latest dist-tag", { runNpm: () => ({ status: 0 }) }],
    ["newest tag", { runGit: () => failed() }],
    [
      "GitHub Latest release",
      { runGh: ghFor({ deploymentRef: "v0.3.15", latestReleaseTag: undefined }) },
    ],
  ])("exits 2 when %s could not answer", (source, overrides) => {
    const result = checkReleaseAlignment(alignedSeams(overrides));
    expect(result.unanswered).toEqual([source]);
    expect(releaseAlignmentExitCode(result)).toBe(2);
  });

  it("exits 2 when the deployment list is not a list", () => {
    const runGh = (args) =>
      args[1].includes("/releases/latest")
        ? ok(JSON.stringify({ tag_name: "v0.3.15" }))
        : ok(JSON.stringify({ message: "not found" }));
    const result = checkReleaseAlignment(alignedSeams({ runGh }));
    expect(result.unanswered).toEqual(["newest npm-publish deployment"]);
    expect(releaseAlignmentExitCode(result)).toBe(2);
  });

  it("prefers 2 over 1 when an unanswered source hides whether the rest diverge", () => {
    const result = checkReleaseAlignment(
      alignedSeams({ runGit: gitTags(["v0.3.15", "v1.0.0"]), runNpm: () => failed() }),
    );
    expect(releaseAlignmentExitCode(result)).toBe(2);
  });
});

describe("runReleaseAlignment", () => {
  it("prints the report and returns the exit code of the evaluated result", () => {
    const log = collector();
    const logError = collector();
    const code = runReleaseAlignment({
      env: { GITHUB_REPOSITORY: REPOSITORY },
      manifest: { name: PACKAGE_NAME, version: "0.3.15" },
      seams: alignedSeams({
        runGh: ghFor({ deploymentRef: "v0.3.14", latestReleaseTag: "v0.3.15" }),
      }),
      log,
      logError,
    });
    expect(code).toBe(1);
    expect(logError.messages[0]).toBe("release-alignment: FAIL");
  });

  it("returns 2 when the repository cannot be determined", () => {
    const logError = collector();
    const code = runReleaseAlignment({
      env: {},
      manifest: { name: PACKAGE_NAME, version: "0.3.15" },
      seams: alignedSeams({ runGit: () => failed() }),
      log: collector(),
      logError,
    });
    expect(code).toBe(2);
    expect(logError.messages).toEqual([
      "release-alignment: could not determine GitHub repository.",
    ]);
  });
});

describe("printAlignmentReport", () => {
  it("prints one row per source, padded to the widest source name, then a PASS line", () => {
    const result = checkReleaseAlignment(alignedSeams());
    const log = collector();
    const logError = collector();
    printAlignmentReport(result, { log, logError });
    expect(log.messages).toEqual([
      "release-alignment: source -> value",
      "  checkout version               0.3.15",
      "  npm latest dist-tag            0.3.15",
      "  newest tag                     v0.3.15",
      "  GitHub Latest release          v0.3.15",
      "  newest npm-publish deployment  v0.3.15",
      "release-alignment: PASS - version, tags, published releases, npm channels and deployment records agree.",
    ]);
    expect(logError.messages).toEqual([]);
  });

  it("prints a FAIL line and one '  - <failure>' line per failure for a non-aligned result", () => {
    const result = checkReleaseAlignment(
      alignedSeams({
        runGh: ghFor({ deploymentRef: "v0.3.15", latestReleaseTag: undefined }),
        runNpm: () => failed(),
      }),
    );
    const log = collector();
    const logError = collector();
    printAlignmentReport(result, { log, logError });
    expect(log.messages).toEqual([
      "release-alignment: source -> value",
      "  checkout version               0.3.15",
      "  npm latest dist-tag            UNREADABLE",
      "  newest tag                     v0.3.15",
      "  GitHub Latest release          UNREADABLE",
      "  newest npm-publish deployment  v0.3.15",
    ]);
    expect(logError.messages).toEqual([
      "release-alignment: FAIL",
      "  - npm latest dist-tag could not be read.",
      "  - GitHub Latest release could not be read.",
    ]);
  });
});

// The gate reads its own declaration rather than taking a caller's word for it, so the injected
// seam used above must not be the only thing ever exercised: these four cases pin the real
// producer. The happy path derives its expectation from the repository's own release.yml
// (AGENTS.md section 7 — never restate a formula the code under test owns), and the three negative
// shapes pin the fail-closed contract: an unreadable or unexpected declaration must yield
// undefined and leave a major step failing exactly as it did before this function existed.
describe("declaredReleaseLine", () => {
  const roots = [];

  afterEach(() => {
    while (roots.length > 0) rmSync(roots.pop(), { force: true, recursive: true });
  });

  function rootWith(workflow) {
    const root = mkdtempSync(join(tmpdir(), "keiko-release-line-"));
    roots.push(root);
    if (workflow !== undefined) {
      mkdirSync(join(root, ".github", "workflows"), { recursive: true });
      writeFileSync(join(root, ".github", "workflows", "release.yml"), workflow);
    }
    return root;
  }

  it("reads the line the repository actually declares in its own release workflow", () => {
    const declared = declaredReleaseLine();
    const workflow = readFileSync(".github/workflows/release.yml", "utf8");
    expect(declared).toBeDefined();
    expect(workflow).toContain(`RELEASE_BASE_BRANCH: release/${String(declared)}`);
  });

  it("yields undefined when the declared branch is not a release line", () => {
    expect(declaredReleaseLine(rootWith("env:\n  RELEASE_BASE_BRANCH: dev\n"))).toBeUndefined();
  });

  it("yields undefined when the workflow declares no environment at all", () => {
    const workflow = "on:\n  push:\n    tags:\n      - v*\n";
    expect(declaredReleaseLine(rootWith(workflow))).toBeUndefined();
  });

  // Distinct parser inputs rather than a second spelling of one: an empty value PARSES to null and
  // falls through the nullish default into a pattern miss, while tab indentation makes the YAML
  // parser itself throw (verified: YAMLParseError) and so reaches the catch by a different route
  // than an unreadable file does. Both must still fail closed.
  it("yields undefined when the declared branch is empty", () => {
    expect(declaredReleaseLine(rootWith("env:\n  RELEASE_BASE_BRANCH:\n"))).toBeUndefined();
  });

  it("yields undefined when the workflow is not parseable YAML", () => {
    const workflow = "env:\n\tRELEASE_BASE_BRANCH: release/1.0\n";
    expect(declaredReleaseLine(rootWith(workflow))).toBeUndefined();
  });

  it("yields undefined when the workflow cannot be read", () => {
    expect(declaredReleaseLine(rootWith(undefined))).toBeUndefined();
  });
});

describe("a stable version on next", () => {
  function deploymentReply(path, deployment, missing) {
    const ref = new URLSearchParams(path.split("?")[1]).get("ref");
    if (missing && ref) return ok("[]");
    return ok(JSON.stringify([{ ref: ref ?? "v" + deployment }]));
  }
  function observationDefaults({
    latest = "1.13.0",
    next = "1.14.0",
    deployment = next,
    checkout = next,
    github = latest,
    ...options
  }) {
    return { latest, next, deployment, checkout, github, draft: false, ...options };
  }

  function declaredChannels(channel, checkout, publication, afterPromotion) {
    const current = {
      ...channel,
      releaseTag: "v" + checkout,
      packageVersion: checkout,
      publicationChannel: publication,
    };
    return afterPromotion ? [channel, current] : [current];
  }

  function tagList(latest, checkout, extras = []) {
    return ok(["v1.13.0", "v1.14.0", "v" + latest, "v" + checkout, ...extras].join("\n"));
  }

  function observe(options = {}) {
    const {
      latest,
      next,
      deployment,
      checkout,
      github,
      draft,
      promoted,
      otherMissing,
      observePortable,
    } = observationDefaults(options);
    const channel = {
      packageName: PACKAGE_NAME,
      releaseTag: "v1.14.0",
      distTag: "latest",
      packageVersion: "1.14.0",
      publicationChannel: "next",
    };
    const publishing = options.channel ?? "next";
    return checkReleaseAlignment(
      alignedSeams({
        checkoutVersion: checkout,
        observePortable,
        channels: declaredChannels(channel, checkout, publishing, options.afterPromotion),
        publishedChannel: promoted ? undefined : publishing,
        runGit: ([command, target]) => {
          if (command === "show") {
            expect(target).toEqual("refs/tags/v1.14.0:release-impact.catalog.json");
            return ok(JSON.stringify({ entries: [channel] }));
          }
          return tagList(latest, checkout, options.extraTags);
        },
        runNpm: () => ok(JSON.stringify({ latest, next })),
        runGh: ([, path]) => {
          if (path.endsWith("releases/latest"))
            return ok(JSON.stringify({ tag_name: "v" + github }));
          if (path.endsWith("releases/tags/v" + next))
            return ok(JSON.stringify({ tag_name: "v" + next, draft, prerelease: false }));
          if (path.includes("deployments?")) return deploymentReply(path, deployment, otherMissing);
          throw new Error(path);
        },
      }),
    );
  }

  it("counts a previously promoted next as the predecessor of the following next", () => {
    const later = { latest: "1.14.0", next: "1.15.0", afterPromotion: true };
    expect(observe(later).failures).toEqual([]);
    expect(observe({ ...later, extraTags: ["v1.14.1"] }).aligned).toBe(false);
  });

  it("refuses a missing predecessor deployment", () => {
    expect(observe({ otherMissing: true }).aligned).toBe(false);
  });

  it("needs the promoted deployment after maintenance", () => {
    expect(observe({ latest: "1.14.0", deployment: "1.13.1", promoted: true }).aligned).toBe(false);
    expect(observe({ latest: "1.14.0", deployment: "1.14.0", promoted: true }).aligned).toBe(true);
  });

  it("keeps a private draft subject to the same timed observation", () => {
    const observePortable = () => "2027-01-02T00:00:00Z";
    expect(observe({ draft: true, promoted: true, observePortable }).pendingUntil).toBe(
      observePortable(),
    );
    expect(observe({ draft: true, observePortable }).aligned).toBe(false);
    expect(observe({ draft: true, promoted: true, observePortable: () => "" }).aligned).toBe(false);
  });

  it("proves both public channels independently", () => {
    expect(observe().failures).toEqual([]);
  });

  it("allows a verified maintenance draft while next remains public", () => {
    const observePortable = () => "2027-01-02T00:00:00Z";
    const maintenance = {
      latest: "1.13.1",
      checkout: "1.13.1",
      channel: "latest",
      deployment: "1.13.1",
      github: "1.13.0",
      promoted: true,
    };
    expect(observe({ ...maintenance, observePortable }).pendingUntil).toBe(observePortable());
    expect(observe({ ...maintenance, observePortable: () => "" }).aligned).toBe(false);
  });

  it("accepts a later patch on latest while next stays ahead", () => {
    expect(
      observe({
        latest: "1.13.1",
        deployment: "1.13.1",
        checkout: "1.13.1",
        channel: "latest",
      }).failures,
    ).toEqual([]);
  });

  it("permits promotion of the exact published bytes only after both latest surfaces move", () => {
    expect(observe({ latest: "1.14.0", checkout: "1.14.0", promoted: true }).aligned).toBe(true);
    expect(observe({ latest: "1.14.0", checkout: "1.14.0" }).aligned).toBe(false);
  });

  it("fails closed on a contradictory version declaration", () => {
    const argument = {
      packageName: PACKAGE_NAME,
      packageVersion: "1.14.0",
      releaseTag: "v1.14.0",
      publicationChannel: "next",
    };
    expect(() =>
      checkReleaseAlignment(alignedSeams({ channels: [argument], runGit: gitTags(["v1.14.0"]) })),
    ).toThrow();
  });

  it.each([
    { next: "0.3.3" },
    { deployment: "1.12.0" },
    { github: "1.14.0" },
    { draft: true },
    { latest: "1.14.0", github: "1.13.0" },
  ])("refuses channel drift %j", (change) => {
    expect(observe(change).aligned).toBe(false);
  });
});

describe("the newest published version on either channel", () => {
  const diverges = (result) =>
    result.failures.some((failure) => failure.includes("diverges from npm"));

  function observeTwoChannels({ next = "0.4.0", checkout, skipped = [], tags }) {
    return checkReleaseAlignment(
      alignedSeams({
        checkoutVersion: checkout,
        runNpm: () => ok(JSON.stringify({ latest: "0.3.15", next })),
        runGit: gitTags(tags ?? ["v0.3.15"]),
        readSkippedVersions: () => skipped,
      }),
    );
  }

  it("accepts a release cut one step ahead of next", () => {
    expect(diverges(observeTwoChannels({ checkout: "0.5.0" }))).toBe(false);
  });

  it("still fails when a number is passed over without an entry", () => {
    expect(diverges(observeTwoChannels({ checkout: "0.6.0" }))).toBe(true);
  });

  it("steps over a deliberately skipped version", () => {
    expect(diverges(observeTwoChannels({ checkout: "0.6.0", skipped: ["0.5.0"] }))).toBe(false);
  });

  it("measures a new minor from next, not from an older latest", () => {
    expect(diverges(observeTwoChannels({ next: "0.6.0", checkout: "0.4.0" }))).toBe(true);
  });

  it("keeps a maintenance patch on latest while next is ahead", () => {
    expect(diverges(observeTwoChannels({ checkout: "0.3.16" }))).toBe(false);
  });

  it("does not count the tag of a skipped version as a release", () => {
    const result = checkReleaseAlignment(
      alignedSeams({
        checkoutVersion: "0.3.17",
        runGit: gitTags(["v0.3.14", "v0.3.15", "v0.3.16"]),
        readSkippedVersions: () => ["0.3.16"],
      }),
    );
    expect(result.failures).toEqual([]);
  });

  it("refuses a channel that names a skipped version", () => {
    const result = observeTwoChannels({ checkout: "0.5.0", skipped: ["0.4.0"] });
    expect(result.failures).toContain(
      "npm next names 0.4.0, which is declared as a skipped version.",
    );
  });
});

describe("the skipped version register", () => {
  it("names every skipped version with its reason", () => {
    expect(declaredSkippedVersions()).toEqual(["1.16.0", "1.17.0"]);
  });

  it("refuses an entry without a reason", () => {
    const read = () => JSON.stringify({ versions: [{ version: "1.16.0", reason: " " }] });
    expect(() => declaredSkippedVersions(read)).toThrow(/reason/u);
  });
});
