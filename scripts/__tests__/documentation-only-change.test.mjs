import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { isDocumentationOnlyChange } from "../lib/documentation-only-change.mjs";
import { isBrowserEngineRelevantChange } from "../lib/browser-engine-relevant-change.mjs";
import { isWindowsRelevantChange } from "../lib/windows-relevant-change.mjs";
import {
  changedPaths,
  crossPlatformOsForEvent,
  main,
  resolveVerdict,
  verdictLine,
} from "../check-documentation-only-change.mjs";
import { gitFixtureEnv } from "../../tests/support/git-fixture-env.ts";

describe("isDocumentationOnlyChange", () => {
  it("accepts prose, ADRs and root markdown", () => {
    expect(
      isDocumentationOnlyChange([
        "docs/qa/local-gates.md",
        "docs/adr/ADR-0156-measurement-and-verdict-separation.md",
        "AGENTS.md",
        "README.md",
      ]),
    ).toBe(true);
  });

  // Everything below must force the full matrix. Each entry is a way a "documentation" change could
  // otherwise smuggle in something that breaks the product.
  it.each([
    ["a source file", ["docs/qa/local-gates.md", "packages/keiko-ui/src/app/page.tsx"]],
    ["a workflow", ["README.md", ".github/workflows/ci.yml"]],
    ["a script", ["AGENTS.md", "scripts/check-perf-evidence.mjs"]],
    ["the lockfile", ["README.md", "package-lock.json"]],
    ["a manifest", ["README.md", "package.json"]],
    ["committed evidence", ["README.md", "docs/release/1209-perf-evidence.json"]],
    ["the coverage baseline", ["README.md", "docs/qa/package-coverage-baseline.json"]],
    ["a test", ["README.md", "tests/e2e/coding-workbench-1990.spec.ts"]],
    ["a config", ["README.md", "tsconfig.json"]],
    ["a dotfile", ["README.md", ".prettierignore"]],
    ["a non-markdown doc asset", ["docs/design-system/evidence/proof.png"]],
  ])("refuses a change set containing %s", (_label, paths) => {
    expect(isDocumentationOnlyChange(paths)).toBe(false);
  });

  it("refuses an empty change set — detection failed, so run everything", () => {
    expect(isDocumentationOnlyChange([])).toBe(false);
  });

  it("refuses a malformed change set rather than guessing", () => {
    expect(isDocumentationOnlyChange(undefined)).toBe(false);
    expect(isDocumentationOnlyChange(["README.md", ""])).toBe(false);
    expect(isDocumentationOnlyChange([null])).toBe(false);
  });
});

// Governance configuration may never buy a reduced matrix, however prose-like the file looks.
describe("governance configuration is not documentation", () => {
  it.each([
    ".github/CODEOWNERS",
    ".github/workflows/ci.yml",
    ".github/dependabot.yml",
    "docs/qa/package-coverage-baseline.json",
    "docs/release/1209-perf-evidence.json",
  ])("rejects %s", (path) => {
    expect(isDocumentationOnlyChange([path])).toBe(false);
    expect(isDocumentationOnlyChange(["README.md", path])).toBe(false);
  });
});

describe("isWindowsRelevantChange", () => {
  it.each([
    ["native sources", ["native/portable-launcher/keiko-portable-launcher.c"]],
    ["Windows native quality gate", ["scripts/check-windows-native-quality.ps1"]],
    ["Windows smoke fixture", ["scripts/__tests__/windows-cmd-spawn-smoke.mjs"]],
    ["Windows shell wrapper", ["packages/keiko-tools/src/windows-shell.ts"]],
    ["Git executable resolver", ["packages/keiko-git/src/git-executable.ts"]],
    ["portable handoff plan", ["packages/keiko-server/src/update-portable-handoff-plan.ts"]],
    [
      "Windows portable generation",
      ["packages/keiko-server/src/update-portable-windows-generation.ts"],
    ],
    ["Windows setup producer", ["scripts/build-windows-portable-setup.mjs"]],
    ["shared Windows MSVC helper", ["scripts/lib/windows-msvc.mjs"]],
    ["the CI workflow that owns the lane", [".github/workflows/ci.yml"]],
  ])("reports Windows-relevant for %s", (_label, paths) => {
    expect(isWindowsRelevantChange(paths)).toBe(true);
  });

  it.each([["documentation", ["README.md", "docs/qa/local-gates.md"]]])(
    "reports non-Windows-relevant for %s",
    (_label, paths) => {
      expect(isWindowsRelevantChange(paths)).toBe(false);
    },
  );

  it.each([
    ["a version bump", ["package.json", "package-lock.json"]],
    ["UI code", ["packages/keiko-ui/src/app/components/desktop/windows/WindowFrame.tsx"]],
    ["root runtime code", ["src/cli/index.ts"]],
    ["e2e tests", ["tests/e2e/coding-workbench-1990.spec.ts"]],
    ["compiler configuration", ["tsconfig.json"]],
  ])("keeps the Windows proof for %s", (_label, paths) => {
    expect(isWindowsRelevantChange(paths)).toBe(true);
  });

  it.each([
    ["an unknown top-level file", ["new-tooling.toml"]],
    ["an unknown script", ["scripts/new-release-helper.mjs"]],
    ["an unknown package source", ["packages/keiko-server/src/correlation.ts"]],
    ["a traversal path", ["docs/../packages/keiko-server/src/update-portable.ts"]],
    ["an empty change set", []],
    ["a malformed path", ["README.md", ""]],
  ])("fails open for %s", (_label, paths) => {
    expect(isWindowsRelevantChange(paths)).toBe(true);
  });
});

describe("isBrowserEngineRelevantChange", () => {
  it.each([
    ["packages/keiko-ui/src/app/page.tsx"],
    ["packages/keiko-editor/src/index.ts"],
    ["packages/keiko-contracts/src/index.ts"],
    ["packages/keiko-server/src/http.ts"],
    ["packages/keiko-cli/src/ui.ts"],
    ["tests/e2e/smoke.spec.ts"],
    ["design-system/keiko-tokens.css"],
    ["package-lock.json"],
    ["package.json"],
    [".github/workflows/ci.yml"],
    ["scripts/lib/ui-browser-evidence.mjs"],
    ["scripts/check-e2e-suite-wiring.mjs"],
    // The Playwright webServer, the BFF it starts, the package build and their helpers (#4810
    // review): a tooling script that does not name the UI can still build, serve or drive it.
    ["scripts/dev-runner.mjs"],
    ["scripts/dev-bff.mjs"],
    ["scripts/lib/dev-bff-env.mjs"],
    ["scripts/build-packages.mjs"],
    ["scripts/lib/host-executable.mjs"],
    ["scripts/check-dependency-currency.mjs"],
    // keiko-security feeds the Content-Security-Policy the BFF sends to every engine.
    ["packages/keiko-security/src/hashing.ts"],
    ["src/index.ts"],
    ["an-unknown-top-level-file"],
  ])("runs Firefox and WebKit for %s", (path) => {
    expect(isBrowserEngineRelevantChange(["docs/x.md", path])).toBe(true);
  });

  it("skips them when every path is one no browser executes", () => {
    expect(
      isBrowserEngineRelevantChange([
        "docs/qa/local-gates.md",
        "README.md",
        "native/windows/helper.c",
        "packages/keiko-memory-vault/src/vault.ts",
        "packages/keiko-model-gateway/src/http.ts",
        "scripts/__tests__/check-dependency-currency.test.mjs",
      ]),
    ).toBe(false);
  });

  it("fails open on an empty, malformed or traversing change set", () => {
    expect(isBrowserEngineRelevantChange([])).toBe(true);
    expect(isBrowserEngineRelevantChange(undefined)).toBe(true);
    expect(isBrowserEngineRelevantChange([""])).toBe(true);
    expect(isBrowserEngineRelevantChange([42])).toBe(true);
    expect(isBrowserEngineRelevantChange(["packages/keiko-git/../keiko-ui/x.ts"])).toBe(true);
  });

  it("is reported by the verdict and fails open when the change set is unknown", () => {
    const backend = resolveVerdict("base", "head", () => ["packages/keiko-git/src/x.ts"]);
    expect(backend.browserEnginesRelevant).toBe(false);
    const thrown = resolveVerdict("base", "head", () => {
      throw new Error("no git");
    });
    expect(thrown.browserEnginesRelevant).toBe(true);
    expect(verdictLine({ ...backend })).toContain("Firefox/WebKit skipped");
  });
});

describe("changedPaths", () => {
  it("lists both sides of a rename, so moving browser code into docs stays relevant", () => {
    const repository = mkdtempSync(join(tmpdir(), "keiko-renames-"));
    const git = (...args) =>
      execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
        cwd: repository,
        encoding: "utf8",
        env: {
          ...gitFixtureEnv(),
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.invalid",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.invalid",
        },
      }).trim();
    git("init", "-q");
    mkdirSync(join(repository, "packages", "keiko-ui"), { recursive: true });
    mkdirSync(join(repository, "docs"));
    writeFileSync(join(repository, "packages", "keiko-ui", "x.ts"), "export const x = 1;\n");
    git("add", ".");
    git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    git("mv", "packages/keiko-ui/x.ts", "docs/x.md");
    git("commit", "-q", "-m", "move");
    const paths = changedPaths(base, git("rev-parse", "HEAD"), repository);
    expect(paths).toEqual(expect.arrayContaining(["docs/x.md", "packages/keiko-ui/x.ts"]));
    expect(isBrowserEngineRelevantChange(paths)).toBe(true);
  });
});

describe("resolveVerdict", () => {
  it("reports documentation-only for a prose change set", () => {
    const verdict = resolveVerdict("base", "head", () => ["README.md", "docs/qa/local-gates.md"]);
    expect(verdict.documentationOnly).toBe(true);
    expect(verdict.windowsRelevant).toBe(false);
    expect(verdict.reason).toContain("2 changed path(s)");
  });

  it("reports false when the change set contains code", () => {
    const verdict = resolveVerdict("base", "head", () => ["README.md", "src/index.ts"]);
    expect(verdict.documentationOnly).toBe(false);
    expect(verdict.windowsRelevant).toBe(true);
  });

  it("reports Windows relevance independently from documentation-only", () => {
    const verdict = resolveVerdict("base", "head", () => [
      "packages/keiko-tools/src/windows-shell.ts",
    ]);
    expect(verdict.documentationOnly).toBe(false);
    expect(verdict.windowsRelevant).toBe(true);
  });

  // Every way the decision can go wrong must land on "run everything".
  it("refuses without a base sha", () => {
    expect(resolveVerdict("", "head", () => ["README.md"])).toEqual({
      documentationOnly: false,
      reason: "no base sha supplied",
      windowsRelevant: true,
      browserEnginesRelevant: true,
    });
  });

  it("refuses on a non-string base sha", () => {
    expect(resolveVerdict(undefined, "head", () => ["README.md"]).documentationOnly).toBe(false);
  });

  it("refuses when the change set cannot be resolved", () => {
    const verdict = resolveVerdict("base", "head", () => {
      throw new TypeError("git exploded");
    });
    expect(verdict.documentationOnly).toBe(false);
    expect(verdict.windowsRelevant).toBe(true);
    expect(verdict.reason).toContain("TypeError");
  });

  it("refuses on an empty change set rather than assuming prose", () => {
    expect(resolveVerdict("base", "head", () => []).documentationOnly).toBe(false);
    expect(resolveVerdict("base", "head", () => []).windowsRelevant).toBe(true);
  });
});

describe("verdictLine", () => {
  it("names the full matrix whenever the answer is false", () => {
    expect(verdictLine({ documentationOnly: false, reason: "x", windowsRelevant: true })).toContain(
      "running the full matrix",
    );
  });

  it("reports the reduced matrix accurately", () => {
    expect(
      verdictLine({ documentationOnly: false, reason: "x", windowsRelevant: false }),
    ).toContain("running the macOS matrix");
  });

  it("reports the documentation-only skip accurately", () => {
    expect(verdictLine({ documentationOnly: true, reason: "x", windowsRelevant: false })).toContain(
      "cross-platform matrix skipped",
    );
  });
});

describe("crossPlatformOsForEvent", () => {
  const full = ["macos-latest", "windows-latest"];

  it.each(["push", "workflow_dispatch", "merge_group", "schedule", ""])(
    "uses the full fail-open matrix for %s",
    (eventName) => {
      expect(crossPlatformOsForEvent(false, eventName)).toEqual(full);
    },
  );

  it("omits Windows only for a positively classified pull request", () => {
    expect(crossPlatformOsForEvent(false, "pull_request")).toEqual(["macos-latest"]);
    expect(crossPlatformOsForEvent(true, "pull_request")).toEqual(full);
  });
});

describe("the change-scope entry point", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("resolves a real change set through git when no lister is injected", () => {
    // Exercises the production git path: HEAD against itself is empty, so the answer is "run
    // everything" for a reason the injected tests above cannot reach.
    expect(resolveVerdict("HEAD", "HEAD").documentationOnly).toBe(false);
  });

  it("reports false for an unresolvable ref rather than skipping the matrix", () => {
    const verdict = resolveVerdict("refs/keiko/no-such-ref-for-tests", "HEAD");
    expect(verdict.documentationOnly).toBe(false);
    expect(verdict.reason).toContain("could not resolve the change set");
  });

  it("labels a non-Error failure as unknown instead of crashing", () => {
    const verdict = resolveVerdict("HEAD", "HEAD", () => {
      throw "not an Error instance";
    });
    expect(verdict.documentationOnly).toBe(false);
    expect(verdict.reason).toContain("unknown");
  });

  it("writes the verdict to the step output when GitHub supplies one", () => {
    const outputPath = join(mkdtempSync(join(tmpdir(), "keiko-doc-scope-")), "output.txt");
    process.env.GITHUB_OUTPUT = outputPath;
    process.env.KEIKO_CHANGE_BASE_SHA = "HEAD";
    process.env.KEIKO_CHANGE_HEAD_SHA = "HEAD";
    process.env.GITHUB_EVENT_NAME = "pull_request";

    main();

    expect(readFileSync(outputPath, "utf8")).toBe(
      "documentation-only=false\n" +
        "windows-relevant=true\n" +
        'cross-platform-os=["macos-latest","windows-latest"]\n' +
        "browser-engines-relevant=true\n",
    );
  });

  it("stays silent when no step output is configured", () => {
    delete process.env.GITHUB_OUTPUT;
    delete process.env.KEIKO_CHANGE_BASE_SHA;

    expect(() => {
      main();
    }).not.toThrow();
  });
});
