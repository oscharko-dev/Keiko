import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveHostExecutable } from "../lib/host-executable.mjs";

import { changedPaths, resolveVerdict } from "../check-documentation-only-change.mjs";
import { runSelector } from "../select-ci-tests.mjs";

function write(root, path, text) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function fixture(root, version, path = "packages/keiko-editor/src/range.ts") {
  const hooks = join(root, ".empty-hooks");
  mkdirSync(hooks);
  const git = (...args) =>
    execFileSync(
      resolveHostExecutable("git"),
      [
        "-c",
        "user.name=Selector fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgsign=false",
        "-c",
        `core.hooksPath=${hooks}`,
        ...args,
      ],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  const manifest = (name, dependencyFields) => JSON.stringify({ name, ...dependencyFields });
  const rootManifest = (version) => JSON.stringify({ version, workspaces: ["packages/*"] });
  git("init", "--initial-branch=dev");
  write(root, "package.json", rootManifest("1.0.0"));
  write(root, "packages/keiko-editor/package.json", manifest("editor"));
  write(
    root,
    "packages/keiko-ui/package.json",
    manifest("browser", { devDependencies: { editor: "*" } }),
  );
  write(
    root,
    "packages/keiko-cli/package.json",
    manifest("cli", { optionalDependencies: { browser: "*" } }),
  );
  write(
    root,
    "packages/keiko-tools/package.json",
    manifest("tools", { peerDependencies: { cli: "*" } }),
  );
  write(root, "packages/keiko-sdk/package.json", manifest("sdk"));
  write(root, "packages/keiko-evaluations/package.json", manifest("evaluations"));
  write(root, "packages/keiko-editor/src/range.ts", "export const offset = 1;");
  write(root, "packages/keiko-ui/src/app/page.test.ts", "// dependent test");
  write(root, "packages/keiko-sdk/src/index.test.ts", "// skipped test");
  write(root, "packages/keiko-consumer/package.json", manifest("consumer"));
  write(root, "packages/keiko-consumer/src/index.test.ts", 'await import("editor/range");');
  write(
    root,
    "packages/keiko-parent/package.json",
    manifest("parent", { dependencies: { consumer: "*" } }),
  );
  git("add", ".");
  git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("switch", "-c", "topic");
  for (const file of [path].flat()) write(root, file, "export const offset = 2;");
  write(root, "package.json", rootManifest(version));
  git("add", ".");
  git("commit", "-m", "candidate patch");
  const head = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const candidate = git("commit-tree", tree, "-p", base, "-p", head, "-m", "candidate merge");
  git("switch", "dev");
  return { base, head, candidate, tree };
}

async function evaluate(root, { base, head, candidate }, overrides) {
  const output = join(root, "outputs");
  writeFileSync(output, "");
  const event = join(root, "event.json");
  writeFileSync(event, JSON.stringify({ number: 42 }));
  await runSelector(
    {
      ...process.env,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_BASE_REF: "dev",
      GITHUB_HEAD_REF: "topic",
      GITHUB_OUTPUT: output,
      GITHUB_EVENT_PATH: event,
      RUNNER_TEMP: root,
      GITHUB_STEP_SUMMARY: join(root, "summary.md"),
      KEIKO_CHANGE_BASE_SHA: base,
      KEIKO_CHANGE_HEAD_SHA: head,
      KEIKO_CANDIDATE_SHA: candidate,
      KEIKO_CI_FULL_TESTS: "",
      ...overrides,
    },
    root,
  );
  return readFileSync(output, "utf8");
}

describe("the GitHub CI selector entry point", () => {
  it("names a candidate that was never fetched as the reason for the full plan", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-select-ci-"));
    try {
      const commits = fixture(root, "1.0.0");
      const outputs = await evaluate(root, commits, { KEIKO_CANDIDATE_SHA: "f".repeat(40) });
      expect(outputs).toContain("test-scope=");
      expect(readFileSync(join(root, "summary.md"), "utf8")).toContain(
        "Test selection: selection unavailable (candidate commit not fetched).",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["docs/adr/example.md", true],
    ["packages/keiko-evaluations/src/report.ts", false],
    ["packages/keiko-sdk/src/index.ts", false],
  ])("keeps the existing platform and browser classification for %s", async (path, docs) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-select-ci-"));
    try {
      const commits = fixture(root, "1.0.0", path);
      const classification = resolveVerdict(commits.base, commits.head, (base, head) =>
        changedPaths(base, head, root),
      );
      expect(classification).toMatchObject({
        documentationOnly: docs,
        browserEnginesRelevant: false,
      });
      const output = await evaluate(root, commits, {});
      expect(output).toContain("test-scope=full");
      expect(output).not.toMatch(
        /^(?:documentation-only|browser-engines-relevant|windows-relevant|cross-platform-os)=/mu,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    "package-lock.json",
    "scripts/__tests__/example.test.mjs",
    ".github/workflows/ci.yml",
    "packages/keiko-security/src/redaction.ts",
    "packages/keiko-server/src/store/db.ts",
    "packages/keiko-ui/src/lib/updater.ts",
    "docs/release/notes.md",
    "packages/keiko-evaluations/package.json",
    "packages/keiko-unknown/src/index.ts",
  ])("forces all lanes for protected or unknown input %s", async (path) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-select-ci-"));
    try {
      const commits = fixture(root, "1.0.0", path);
      const output = await evaluate(root, commits, {});
      expect(output).toContain("test-scope=full");
      expect(output).toContain("browser-engines-relevant=true");
      expect(output).toContain("documentation-only=false");
      expect(output).toContain('cross-platform-os=["macos-latest","windows-latest"]');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["same candidate", "1.0.0", {}, false],
    ["off switch", "1.0.0", { KEIKO_CI_FULL_TESTS: "true" }, true],
    ["nightly", "1.0.0", { GITHUB_EVENT_NAME: "schedule" }, true],
    ["release cut", "1.1.0", {}, true],
    ["release target", "1.0.0", { GITHUB_BASE_REF: "release/1.0" }, true],
    ["unexpected head", "1.0.0", { KEIKO_CHANGE_HEAD_SHA: "c".repeat(40) }, true],
    ["invalid candidate", "1.0.0", { KEIKO_CANDIDATE_SHA: "bad" }, true],
  ])("selects the safe plan for %s", async (_label, version, overrides, full) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-select-ci-"));
    try {
      const commits = fixture(root, version);
      const output = await evaluate(root, commits, overrides);
      expect(readFileSync(join(root, "summary.md"), "utf8")).toContain("Test selection:");
      if (full) {
        expect(output).toContain("test-scope=full");
        expect(output).toContain("test-packages=\n");
        expect(output).toContain("browser-engines-relevant=true");
        return;
      }
      expect(output).toContain(
        'test-packages=["keiko-cli","keiko-consumer","keiko-editor","keiko-parent","keiko-tools","keiko-ui"]',
      );
      expect(JSON.parse(readFileSync(join(root, "ci-skipped-tests/skipped.json"), "utf8"))).toEqual(
        {
          pr: 42,
          head: commits.head,
          base: commits.base,
          tree: commits.tree,
          paths: ["packages/keiko-sdk/src/index.test.ts"],
          packages: [
            "keiko-cli",
            "keiko-consumer",
            "keiko-editor",
            "keiko-parent",
            "keiko-tools",
            "keiko-ui",
          ],
        },
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const records = [
  "docs/qa/perf-evidence.md",
  "docs/release/2952-coding-runtime-calibration.json",
  "docs/release/2952-coding-runtime-perf-evidence.json",
  "docs/release/3415-tool-catalog-calibration.json",
  "docs/release/3415-tool-catalog-perf-evidence.json",
  "scripts/coding-runtime-performance-budget.json",
  "scripts/tool-catalog-performance-budget.json",
];
// 2480bb598ae55dd0923eba1d3e4a5531aa443495 → 967be1bd48c6a330b1bde91956c36aee78cca438
describe("measurement records on dev", () => {
  it.each([
    [records, true],
    [[records[0]], true],
    [[...records, "packages/keiko-editor/src/range.ts"], false],
    [["scripts/unknown.mjs"], false],
    [["docs/release/other.json"], false],
  ])("classifies %j", async (paths, expected) => {
    const root = mkdtempSync(join(tmpdir(), "keiko-records-"));
    try {
      const commits = fixture(root, "1.0.0", paths);
      const marker = "measurements-only=true";
      expect((await evaluate(root, commits, {})).includes(marker)).toBe(expected);
      for (const overrides of [
        { GITHUB_BASE_REF: "main" },
        { KEIKO_CI_FULL_TESTS: "true" },
        { GITHUB_HEAD_REF: "release/foo" },
        { KEIKO_CHANGE_HEAD_SHA: "0".repeat(40) },
      ])
        expect(await evaluate(root, commits, overrides)).not.toContain(marker);
      const push = { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/dev" };
      expect(await evaluate(root, commits, push)).not.toContain(marker);
      execFileSync(resolveHostExecutable("git"), ["checkout", "--detach", commits.candidate], {
        cwd: root,
        stdio: "pipe",
      });
      expect((await evaluate(root, commits, push)).includes(marker)).toBe(expected);
      expect(
        await evaluate(root, commits, { ...push, GITHUB_REF: "refs/heads/main" }),
      ).not.toContain(marker);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
