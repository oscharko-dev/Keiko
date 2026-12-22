// Regression guard for release docs drift.
// Keeps the shipped end-user docs aligned with the executable package surface.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

function readText(relativePath: string): string {
  return readFileSync(resolve(process.cwd(), relativePath), "utf8");
}

function readPackageJson(): { scripts: Record<string, string> } {
  return JSON.parse(readText("package.json")) as { scripts: Record<string, string> };
}

function readWorkflowJobBlock(workflowPath: string, jobName: string): string {
  const workflow = readText(workflowPath);
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  if (start === -1) {
    throw new Error(`jobs.${jobName} block not found in ${workflowPath}`);
  }
  const block = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (index > start && /^ {2}[^ ]/u.test(line)) break;
    block.push(line);
  }
  return block.join("\n");
}

function expectPruneBeforePackageSurface(jobBlock: string): void {
  const pruneIndex = jobBlock.indexOf("npm run prune:package-native-optionals");
  const surfaceIndex = jobBlock.indexOf("npm run check:package-surface");

  expect(pruneIndex).toBeGreaterThanOrEqual(0);
  expect(surfaceIndex).toBeGreaterThanOrEqual(0);
  expect(pruneIndex).toBeLessThan(surfaceIndex);
}

// Issue #287 extended the chain with `check:qi-supply-chain` (ADR-0023 D5/D11/D12); issue
// #433 (Epic #423) added `check:version-consistency` so the packed artifact cannot ship with
// a manifest/version mismatch; Epic #423 also restores `arch:check` to the real publish path
// so architecture violations cannot bypass the release hook; Epic #423 post-closure audit
// added `arch:check:negative` immediately after `arch:check` so rule deletions are caught in
// the publish path, not only in CI. Release fix #895 adds native optional dependency pruning
// before architecture/package-surface checks so publisher-machine canvas payloads cannot leak
// into the bundled artifact. Security release hardening adds `check:workspace-supply-chain` before
// package-surface checks so SBOM/license drift blocks packaging. Release hardening for 0.2.0 adds
// `check:publish-manifests` so workspace packages cannot reach npm with private runtime packages or
// wildcard internal dependency specs. Portable delivery #1948 adds `check:portable-manifest` after
// publish-manifest validation so release-impact checks cannot bind an invalid portable artifact
// contract. Issue #1690 adds `check:release-impact` so packed packages carry reviewed update-impact
// metadata, and makes `prepublishOnly` use the stricter publish-mode approval variant. The pin stays
// "exact" against the live `package.json`; it does not lock the chain to a particular historical
// length. The security remediation audit adds generated build artifact pruning, shell-spawn
// guardrails, and the 42-finding regression matrix before package surface checks.
// Issue #2294 puts the governed Node.js/npm runtime check first so packaging cannot execute on an
// unreviewed toolchain before the rest of the release chain has a chance to run.
const PACKAGE_SURFACE_CHAIN = [
  "npm run check:runtime-toolchain",
  "npm run clean",
  "npm run build",
  "npm run prepare:bin",
  "npm run build:ui",
  "npm run check:editor-release-evidence",
  "npm run prune:package-build-artifacts",
  "npm run prune:package-native-optionals",
  "npm run check:shell-spawn-guardrails",
  "npm run check:security-regression-matrix",
  "npm run arch:check",
  "npm run arch:check:negative",
  // #4808: the committed performance pins block the release tarball, not pull requests.
  "npm run check:tool-catalog-performance",
  "npm run check:perf-evidence:editor",
  "npm run check:perf-evidence:workspace",
  "npm run check:perf-evidence:coding-runtime",
  "npm run check:workspace-supply-chain",
  "npm run check:package-surface",
  "npm run check:version-consistency",
  "npm run check:publish-manifests",
  "npm run check:portable-manifest",
  "npm run check:release-impact",
  "npm run check:qi-supply-chain",
].join(" && ");
const PUBLISH_SURFACE_CHAIN = PACKAGE_SURFACE_CHAIN.replace(
  "npm run check:release-impact",
  "npm run check:release-impact:publish",
);

describe("Issue #12 docs drift", () => {
  it("keeps the package-surface chain exact without exposing release engineering docs", () => {
    const pkg = readPackageJson();
    const readme = readText("README.md");

    expect(pkg.scripts.prepack).toBe(PACKAGE_SURFACE_CHAIN);
    expect(pkg.scripts.prepublishOnly).toBe(PUBLISH_SURFACE_CHAIN);
    expect(existsSync(resolve(process.cwd(), "docs", "npm-packaging.md"))).toBe(false);
    expect(readme).not.toContain("npm packaging");
    expect(readme).not.toContain(PACKAGE_SURFACE_CHAIN);
  });

  it("keeps the protected ci workflow and SDK alias contract aligned with issue #433", () => {
    const coreQuality = readWorkflowJobBlock(".github/workflows/ci.yml", "core-quality");
    const ciAggregate = readWorkflowJobBlock(".github/workflows/ci.yml", "ci");
    const sdkIndex = readText("packages/keiko-sdk/src/index.ts");
    const versionGate = readText("scripts/check-version-consistency.mjs");

    expect(coreQuality).toContain("      - run: npm run check:version-consistency");
    expect(ciAggregate).toContain("      - core-quality");
    expect(ciAggregate).toContain('readonly SUCCESS="success" SKIPPED="skipped"');
    expect(ciAggregate).toContain('if [ "$result" != "$SUCCESS" ]');
    expect(sdkIndex).toMatch(
      /^import\s+\{\s*KEIKO_PRODUCT_VERSION\s*\}\s+from\s+"@oscharko-dev\/keiko-contracts\/runtime\/version";$/m,
    );
    expect(sdkIndex).toMatch(
      /^export\s+const\s+SDK_VERSION(?:\s*:\s*string)?\s*=\s*KEIKO_PRODUCT_VERSION;$/m,
    );
    expect(versionGate).toContain("SDK_VERSION does not directly re-export");
    expect(versionGate).toContain(
      'const APPROVED_ROOT_SRC_FILES = ["src/cli/index.ts", "src/index.ts"];',
    );
    expect(versionGate).toContain("root src/ must stay minimal");
    expect(versionGate).toContain("root facade drifted beyond the approved minimal facade");
  });

  it("prunes publisher-native optional dependencies before manual package-surface gates", () => {
    // #4810: the package surface is judged once, in the packaging job.
    expectPruneBeforePackageSurface(
      readWorkflowJobBlock(".github/workflows/ci.yml", "build-scan-sbom-smoke"),
    );

    // #3498 Phase 2 retired the wait-for-required-checks `release-verify` job. ADR-0177 D9 starts the
    // publish from release-advance.yml once the required checks are green, while `publish` still
    // re-verifies them itself before publishing — that is what this pin covers.
    const publish = readWorkflowJobBlock(".github/workflows/release.yml", "publish");
    expect(publish).toContain("Verify required checks for release SHA");
    expect(publish).toContain('RELEASE_SHA="$(git rev-parse HEAD)"');
    expect(publish).toContain('run: npm run release:publish -- --tag "$NPM_DIST_TAG"');
  });

  // The README is written for decision makers; the npm guide carries the operator statements it
  // used to make, so each positive pin reads the guide and each negative pin still reads both.
  it("states that gen-tests and investigate do not persist evidence manifests", () => {
    const readme = readText("docs/install-with-npm.md");
    const runbook = readText("docs/pilot/runbook.md");

    expect(readme).toContain(
      "`keiko gen-tests` and `keiko investigate` print a reviewable report but do not persist an evidence manifest",
    );
    expect(runbook).toContain(
      "`keiko gen-tests` and `keiko investigate` print a reviewable report to stdout and do not persist a manifest",
    );
  });

  it("keeps the README and the npm guide free of per-run manifest claims", () => {
    const guide = readText("docs/install-with-npm.md");

    expect(guide).toMatch(
      /manifest-producing\s+surfaces\s+emit\s+redacted\s+evidence\s+for\s+audit/i,
    );
    for (const text of [readText("README.md"), guide]) {
      expect(text).not.toMatch(/\b(?:every|each)\s+run\b.*\bmanifest\b/i);
    }
  });

  it("keeps shipped README repository docs links resolvable outside the tarball", () => {
    const readme = readText("README.md");

    expect(readme).toContain(
      "https://github.com/oscharko-dev/Keiko/blob/dev/docs/install-with-npm.md",
    );
    expect(readText("docs/install-with-npm.md")).toContain(
      "https://github.com/oscharko-dev/Keiko/blob/dev/docs/ui-runbook.md",
    );
    expect(readme).not.toMatch(/\]\((?:\.\/)?docs\//);
  });

  it("keeps UI runbook config and missing-model errors aligned with the BFF contract", () => {
    const readme = readText("docs/install-with-npm.md");
    const uiRunbook = readText("docs/ui-runbook.md");

    expect(readme).toContain("The UI can create a local runtime config during first-run setup.");
    expect(readme).toContain(
      "uses the configured credential to authenticate requests to your gateway, including requests to list its models",
    );
    expect(uiRunbook).toContain(
      "They are not a standalone UI configuration source when the UI needs to discover models",
    );
    expect(uiRunbook).toContain('"code": "NO_MODEL"');
    expect(uiRunbook).toContain('"message": "No model provider is configured."');
    expect(uiRunbook).not.toContain("NO_MODEL_CONFIGURED");
    expect(uiRunbook).not.toContain(
      "Provide a gateway config via --config or environment variables",
    );
  });

  it("keeps UI host documentation aligned with the loopback bind implementation", () => {
    const readme = readText("docs/install-with-npm.md");
    const uiRunbook = readText("docs/ui-runbook.md");
    const uiCli = readText("packages/keiko-cli/src/ui.ts");
    const uiServer = readText("packages/keiko-server/src/server.ts");
    // GEN-PERF-CLI-001 — the canonical constant lives in the contracts leaf so the
    // CLI resolves it without the server module graph; the server re-exports it.
    const wireContracts = readText("packages/keiko-contracts/src/bff-wire.ts");
    const hostContract = /validate a loopback host value.*server always binds `127\.0\.0\.1`/i;

    expect(readme).toMatch(hostContract);
    expect(uiRunbook).toMatch(hostContract);
    expect(uiCli).toContain('new Set(["127.0.0.1", "localhost"])');
    expect(wireContracts).toContain('export const UI_HOST = "127.0.0.1"');
    expect(uiServer).toContain("export { UI_HOST };");
    expect(uiServer).toContain(
      'export { DEFAULT_UI_PORT } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";',
    );
  });

  it("keeps the shipped default UI port aligned", () => {
    const readme = readText("docs/install-with-npm.md");
    const uiRunbook = readText("docs/ui-runbook.md");
    const wireContracts = readText("packages/keiko-contracts/src/bff-wire.ts");

    expect(wireContracts).toContain("export const DEFAULT_UI_PORT = 1983");
    expect(readme).toContain("Port to bind (default: 1983)");
    expect(uiRunbook).toContain("default port is `1983`");
  });

  it("keeps release docs and UI copy free of customer-specific model wording", () => {
    const combined = [
      readText("README.md"),
      readText("docs/install-with-npm.md"),
      readText("docs/pilot/go-no-go.md"),
      readText("docs/pilot/runbook.md"),
      readText("docs/security-and-audit-boundaries.md"),
      readText("docs/ui-runbook.md"),
      readText("packages/keiko-ui/src/app/components/desktop/widgets/panels/SettingsPanel.tsx"),
    ].join("\n");
    const forbiddenPhrases = [
      ["customer", "model"],
      ["candidate", "customer", "model"],
      ["customer", "domain"],
      ["customer's", "codebase"],
      ["deployment", "target"],
      ["internal", "models"],
      ["internal", "base", "URL"],
      ["private", "model", "capabilities"],
      ["customer", "hosts"],
      ["Customer", "pilot"],
      ["model", "capability", "guide"],
    ];
    const removedGuidePath = resolve(
      process.cwd(),
      "docs",
      "pilot",
      `${["model", "capability", "guide"].join("-")}.md`,
    );

    expect(existsSync(removedGuidePath)).toBe(false);
    for (const phrase of forbiddenPhrases) {
      expect(combined).not.toMatch(new RegExp(phrase.join("\\s+"), "i"));
    }
  });

  it("states that UI model choices are limited to callable chat models", () => {
    const runbook = readText("docs/pilot/runbook.md");
    const uiRunbook = readText("docs/ui-runbook.md");

    expect(runbook).toContain(
      "Keiko selects only configured chat models that pass the gateway smoke test.",
    );
    expect(uiRunbook).toContain("Non-chat models are not offered for chat or workflow execution.");
    expect(runbook).toContain("Keep local gateway configs out of version control.");
  });

  it("keeps README surface coverage from claiming full UI parity", () => {
    const guide = readText("docs/install-with-npm.md");

    expect(guide).toContain("Surface coverage is intentionally not identical.");
    for (const text of [readText("README.md"), guide]) {
      expect(text).not.toContain("These are reachable from all three surfaces");
    }
  });
});
