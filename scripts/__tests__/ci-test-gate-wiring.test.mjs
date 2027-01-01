import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  GOVERNED_RUNTIME_WORKFLOWS,
  governedPinCounts,
  governedRuntimePins,
  readWorkflowNodeLanes,
} from "../lib/workflow-node-lanes.mjs";

// GEN-SYNTH-COVERAGE-003 / GEN-TEST-E2E-001 / GEN-TEST-RELEASE-GATE-*: the audit's core meta-finding
// is "the CI/release gate estate is green but load-bearing in the wrong places" — required proof
// suites were defined in package.json yet wired into NO workflow, and the largest UI surface is
// excluded from the headline `npm test`. This guard pins the wiring itself: if a required test/gate
// command is dropped from ci.yml, or the UI suite loses its dedicated job, THIS test fails. It
// complements check-release-required-workflow-names.mjs (which checks job NAMES, not the commands).

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");

const ci = readFileSync(resolve(repoRoot, ".github/workflows/ci.yml"), "utf8");
/** Windows-only proofs of the cross-platform matrix run in its `full` leg alone (#4855). */
const WINDOWS_FULL_LEG = "runner.os == 'Windows' && matrix.leg == 'full'";
const windowsNativeQuality = readFileSync(
  resolve(repoRoot, "scripts/native-quality/windows-native-quality.ps1"),
  "utf8",
);
const linuxPortableLauncher = readFileSync(
  resolve(repoRoot, "scripts/check-linux-portable-launcher.sh"),
  "utf8",
);
const portableSha256 = readFileSync(
  resolve(repoRoot, "native/portable-launcher/keiko-portable-sha256.h"),
  "utf8",
);
const updateCoordinator = readFileSync(
  resolve(repoRoot, "native/portable-launcher/keiko-portable-update-coordinator.h"),
  "utf8",
);

// Each `cc \` block runs to the first non-indented line, so a pair can only be read out of the
// SAME invocation. A source that is commented out, or pointed at another command's -o target,
// changes the extracted pairs and fails the assertion.
const EXPECTED_LINUX_PROOFS = [
  { output: "keiko-portable-launcher-test", source: "keiko-portable-launcher.test.c" },
  { output: "keiko-portable-sha256-test", source: "keiko-portable-sha256.test.c" },
  { output: "keiko-portable-tree-hash-test", source: "keiko-portable-tree-hash.test.c" },
];

function linuxProofPairs(script) {
  return script
    .split(/^cc \\$/mu)
    .slice(1)
    .map((block) => block.split(/\n(?=\S)/u)[0] ?? "")
    .filter((command) => command.includes("-Werror"))
    .map((command) => ({
      output: /-o "\$scratch\/([A-Za-z0-9._-]+)"/u.exec(command)?.[1],
      source: /portable-launcher\/([A-Za-z0-9._-]+\.test\.c)"/u.exec(command)?.[1],
    }));
}
const windowsLauncher = readFileSync(
  resolve(repoRoot, "native/portable-launcher/keiko-portable-launcher.c"),
  "utf8",
);
const setupBootstrapSource = readFileSync(
  resolve(repoRoot, "native/setup-bootstrap/keiko-setup-bootstrap.c"),
  "utf8",
);
const runtimeSupervisorSource = readFileSync(
  resolve(repoRoot, "native/runtime-supervisor/windows/keiko_runtime_supervisor.c"),
  "utf8",
);
const windowsRfc3161QualityProject = readFileSync(
  resolve(repoRoot, "scripts/native-quality/windows-rfc3161-quality.csproj"),
  "utf8",
);
const windowsRfc3161Source = readFileSync(
  resolve(repoRoot, "scripts/windows-portable-rfc3161.cs"),
  "utf8",
);
const rootVitestConfig = readFileSync(resolve(repoRoot, "vitest.config.ts"), "utf8");
const rootManifest = JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8"));
const uiManifest = JSON.parse(
  readFileSync(resolve(repoRoot, "packages/keiko-ui/package.json"), "utf8"),
);
const extendedE2e = readFileSync(resolve(repoRoot, ".github/workflows/e2e-extended.yml"), "utf8");
const secretScanningQueueWorkflow = readFileSync(
  resolve(repoRoot, ".github/workflows/secret-scanning-queue.yml"),
  "utf8",
);
const htmlManualReleaseEvidence = readFileSync(
  resolve(repoRoot, "docs/qa/html-manual-retrieval-evaluation-evidence.md"),
  "utf8",
);
const retrievalFixtures = readFileSync(
  resolve(repoRoot, "packages/keiko-evaluations/src/local-knowledge/fixtures.ts"),
  "utf8",
);

it("runs the selected Windows OpenCode proof without release authority", () => {
  const job = parse(ci).jobs["cross-platform-smoke"];
  const proof = job.steps.find(
    (step) => step.name === "Qualify the selected Windows OpenCode through the shipping supervisor",
  );
  expect(proof).toMatchObject({
    if: WINDOWS_FULL_LEG,
    shell: "pwsh",
    run: 'node scripts/testing/qualify-opencode-windows-candidate.mjs --compiled-package "$($PWD.Path)/node_modules/@oscharko-dev/keiko-coding-runtime-win32-x64"',
  });
  expect(job.permissions).toEqual({ contents: "read" });
});

// Each hosted entry that starts OpenCode inside the Windows AppContainer needs the stock client
// entry on the mount manager, which GitHub's server images lack. A new entry must restore it too.
it("restores the stock container access before every hosted Windows OpenCode qualification", () => {
  const entries =
    /qualify-opencode-windows-candidate|--npm-runtime-(?:release|target)|opencode-runtime-approval\.mjs qualify/u;
  const qualified = [];
  const workflows = resolve(repoRoot, ".github/workflows");
  for (const file of readdirSync(workflows).filter((name) => /\.ya?ml$/u.test(name))) {
    const { jobs } = parse(readFileSync(resolve(workflows, file), "utf8"));
    for (const [name, job] of Object.entries(jobs)) {
      const steps = job.steps ?? [];
      const proof = steps.findIndex((step) => entries.test(step.run ?? ""));
      if (proof === -1) continue;
      if (file === "coding-workbench-customer-shape.yml" && name === "published-mac-runtime") {
        // This second entry invokes the same admission harness only on the two native Macs.
        expect(job["runs-on"]).toBe("${{ matrix.runner }}");
        expect(job.strategy.matrix.include.map(({ runner }) => runner)).toStrictEqual([
          "macos-26",
          "macos-15-intel",
        ]);
        expect(job.strategy.matrix).toStrictEqual({ include: job.strategy.matrix.include });
        expect(steps[proof].run).toContain("--npm-runtime-release");
        continue;
      }
      qualified.push(`${file}:${name}`);
      expect(steps[proof - 1], `${file}:${name}`).toEqual({
        name: "Restore the stock container access of the hosted Windows image",
        // The cross-platform matrix runs Windows-only proofs in its `full` leg alone (#4855).
        if: ["ci.yml", "ci-simple.yml"].includes(file)
          ? WINDOWS_FULL_LEG
          : "runner.os == 'Windows'",
        shell: "pwsh",
        "timeout-minutes": 5,
        run: "./scripts/restore-hosted-windows-container-access.ps1",
      });
    }
  }
  expect(qualified.toSorted()).toEqual([
    "ci-simple.yml:cross-platform-smoke",
    "ci.yml:cross-platform-smoke",
    "coding-workbench-customer-shape.yml:qualify-npm-runtime",
    "opencode-runtime-qualification.yml:qualify",
  ]);
});

it("never changes device access outside a disposable hosted runner", () => {
  const script = readFileSync(
    resolve(repoRoot, "scripts/restore-hosted-windows-container-access.ps1"),
    "utf8",
  );
  const guard = script.indexOf('$env:RUNNER_ENVIRONMENT -cne "github-hosted"');
  expect(guard).toBeGreaterThan(-1);
  expect(guard).toBeLessThan(script.indexOf("Add-Type"));
});

// GEN-TEST-E2E-005: the editor/git/LK browser suites were wired into no workflow and could silently
// rot. e2e-extended.yml runs them on a schedule; pin that they stay wired.
// #2474: the Code-task journeys (#2385/#2386) joined the same workflow after shipping orphaned;
// every Wave-1 child of epic #2473 extends them, so their wiring is pinned the same way.
const REQUIRED_EXTENDED_SUITES = [
  "test:e2e:editor-baseline-1377",
  "test:e2e:editor-layout-1375",
  "test:e2e:coding-workbench-2253",
  "test:e2e:formatting-1380",
  "test:e2e:language-intelligence-1383",
  "test:e2e:git-changes-1575",
  "test:e2e:local-knowledge",
  "test:e2e:code-task:opencode-tracer",
  "test:e2e:coding-send-after-undo",
  "test:e2e:code-task:authority",
  "test:e2e:code-task-research-2387",
];

// Every command here must run in a GitHub workflow on the default-branch path. Each maps to a
// release-blocker gate closed by an earlier remediation step; dropping any of them re-opens a
// "green but unproven" gap.
const REQUIRED_CI_COMMANDS = [
  // Coverage: package + UI ratchets (headline npm test excludes UI, so the UI job is mandatory).
  // Issue #2704 / ADR-0157 split the serial `npm run test:coverage:quality` chain into parallel
  // measuring jobs plus one judging job. The pin follows the chain rather than the old entry point:
  // every link it used to cover is asserted individually, so no part of it can go missing.
  //
  // Issue #2705 / ADR-0158 D2 then collapsed the six per-run evaluations behind
  // `check:coverage:quality` into ONE invocation covering all four metrics, the per-file floors and
  // the strict release targets. The chain pin is unchanged; what it points at now evaluates more in
  // a single parse. `check:coverage:ui` is gone with the duplicate UI execution it judged — the
  // exactly-once assertion below is what replaced it.
  "npm run test:coverage:packages:shard",
  "npm run test:coverage:packages:merge",
  "npm run test:coverage:scripts:shard",
  "npm run test:coverage:scripts:merge",
  "npm run check:coverage:quality",
  "npm run test:coverage:ui",
  // Browser release proof.
  "npm run test:e2e:smoke",
  "npm run test:e2e:update-ui-1696 -- --grep @real-bff-outage",
  "npm run test:e2e:editor-debugging-2348",
  // Performance e2e evidence + freshness/budget gate (Step 07, GEN-TEST-E2E-001).
  // #4808: the editor D12 evidence is judged by `check:perf-evidence` (target `all`) after
  // integration; the per-target pull-request step was retired with the other evidence pins.
  "npm run test:e2e:workspace-perf",
  "npm run check:perf-evidence",
  // Grounding/retrieval release gates (Step 05, RB-4/RB-5).
  "npm run check:retrieval-quality",
  "npm run check:grounded-retrieval-quality",
  "npm run check:grounded-faithfulness",
  "npm run check:grounded-entailment",
  // Knowledge M2 closeout gate (Knowledge M2.8, Epic #2556): the wave's anti-false-green artifact.
  // It shipped defined in package.json but wired into NO workflow — exactly the meta-finding this
  // guard exists for. Pin it so it cannot silently unwire again.
  "npm run check:knowledge-m2-closeout",
  "npm run check:context-quality",
  // Server error observability gate (Step 11, RB-6 / GEN-OBS-DIAGNOSTICS-901): the top-level 500 must
  // carry a correlation id + logged cause. Goes red against a bare error-swallowing `.catch`. It runs
  // inside the Activity Log implementation gate, whose composition and required-job placement are
  // pinned step by step in check-activity-log.test.mjs.
  "npm run check:activity-log",
  // Editor bundle release evidence (Step 06, RB-3).
  "npm run check:editor-release-evidence",
  "npm run check:update-ui-evidence",
  // Version-drift governance (Step 06, RB-15).
  "npm run check:version-consistency",
  // Every value derived from the tree is regenerated and must be current (docs/qa/generated-values.md).
  "npm run verify:generated",
  // Dependency-placement hygiene (Step 11, GEN-SYNTH-COVERAGE-005 / GEN-PKG-DEPENDENCY-001/003/004):
  // the dependency verifier the general audit never completed — no @types/* in runtime deps, engines
  // floors present, build-tool script imports declared at root.
  "npm run check:dependency-hygiene",
  "npm run check:knip",
  "npm run check:external-quality-config",
  "npm run check:semantic-duplication",
  // Formatting baseline + ADR registry integrity (Step 10, RB-19 / GEN-SYNTH-MISSING-EVIDENCE-001 /
  // GEN-DOC-ADR-002): format:check was unwired while 205 files drifted; check:adr-index guards the
  // ADR numbering-collision fix so a duplicate/unindexed ADR can never silently return.
  "npm run format:check",
  "npm run check:adr-index",
  "npm run check:instrument-register",
  // Sonar scope and native compensation must remain required CI evidence.
  "npm run check:sonar-scope",
  "npm run check:native:macos",
  "npm run check:native:windows",
];

const REQUIRED_HTML_MANUAL_RELEASE_GATES = [
  "check:retrieval-quality",
  "check:grounded-retrieval-quality",
  "check:grounded-faithfulness",
  "Leakage suites",
  "typecheck",
  "lint",
  "format:check",
  "arch:check",
];

const HTML_MANUAL_FIXTURE_IDS = [
  ...new Set(
    [...retrievalFixtures.matchAll(/\n\s*id: "(html-manual-[^"]+)"/gu)].map((match) =>
      String(match[1]),
    ),
  ),
];

describe("CI test/gate wiring guard", () => {
  it("keeps package coverage blob paths aligned with the governed Vitest 4 reporter", () => {
    expect(rootManifest.scripts["test:coverage:packages:shard"]).toContain("--reporter=blob");
    expect(rootManifest.scripts["test:coverage:packages:merge"]).toContain(
      "--mergeReports=.vitest-reports",
    );
    expect(ci).toContain("path: .vitest-reports/");
    expect(ci).toContain("path: .vitest-reports\n");
    expect(ci).toContain("find .vitest-reports -maxdepth 1 -name 'blob-*.json'");
    expect(ci).toContain("run: rm -rf .vitest-reports .vitest-reports-scripts");
    expect(rootManifest.scripts["test:coverage:scripts:shard"]).toContain("--reporter=blob");
    expect(rootManifest.scripts["test:coverage:scripts:merge"]).toContain(
      "--mergeReports=.vitest-reports-scripts",
    );
    expect(ci).toContain("find .vitest-reports-scripts -maxdepth 1 -name 'blob-*.json'");
  });

  it("runs the portable handoff protocol fixture suite on a genuine Windows host", () => {
    const windowsJobStart = ci.indexOf("  cross-platform-smoke:");
    const windowsJobEnd = ci.indexOf("\n  firefox-smoke:", windowsJobStart);
    const windowsJob = ci.slice(windowsJobStart, windowsJobEnd);
    const buildStep = ci.indexOf("      - name: Build", windowsJobStart);
    const fixtureStep = ci.indexOf(
      "      - name: Verify the Windows portable handoff protocol fixture",
      windowsJobStart,
    );
    const nextStep = ci.indexOf(
      "      - name: Verify Git executable Windows reparse containment",
      fixtureStep,
    );
    expect(windowsJobStart).toBeGreaterThan(-1);
    // Only the macOS leg ever leaves its platform, where our Mac proved it (docs/qa/local-ci.md).
    expect(windowsJob).toContain(
      "runs-on: ${{ matrix.os == 'macos-latest' && (needs.mac-smoke-proof.outputs.ours == 'true' || (!startsWith(github.run_id, '0') && (github.event_name == 'pull_request' && github.base_ref == 'dev' || github.event_name == 'push' && github.ref == 'refs/heads/dev'))) && 'ubuntu-latest' || matrix.os }}",
    );
    expect(windowsJob).toContain(
      "fromJSON(needs.verified-tree.outputs.plan-os || needs.change-scope.outputs.cross-platform-os)",
    );
    expect(buildStep).toBeGreaterThan(-1);
    expect(buildStep).toBeLessThan(windowsJobEnd);
    expect(fixtureStep).toBeGreaterThan(buildStep);
    expect(fixtureStep).toBeLessThan(windowsJobEnd);
    expect(nextStep).toBeGreaterThan(fixtureStep);
    const fixtureGate = ci.slice(fixtureStep, nextStep);
    expect(fixtureGate).toContain("if: runner.os == 'Windows'");
    expect(fixtureGate).toContain(
      "node node_modules/vitest/vitest.mjs run packages/keiko-server/src/update-portable-handoff-plan.test.ts",
    );
    expect(fixtureGate).toContain(
      "packages/keiko-server/src/update-portable-handoff-receipts.test.ts",
    );
  });

  it("refreshes workspace evidence without replacing the immutable D12 comparison", () => {
    const uiStart = ci.indexOf("\n  ui:\n");
    const evidenceStep = ci.slice(
      uiStart,
      ci.indexOf("      - name: Security audit UI dependencies", uiStart),
    );
    const performanceStep = ci.slice(
      ci.indexOf("      - name: Refresh workspace performance evidence"),
      ci.indexOf("      - name: Build package and UI assets"),
    );
    expect(performanceStep).toContain("npm run test:e2e:workspace-perf");
    expect(performanceStep).not.toContain("npm run test:e2e:editor-perf");
    expect(performanceStep).not.toContain("rm -f docs/release/1209-perf-evidence.json");
    // #4808 (owner decision 2026-12-17): no committed-evidence pin runs before the functional UI
    // checks any more; the release tarball stage (prepack) blocks on all four.
    for (const pin of [
      "npm run check:tool-catalog-performance",
      "npm run check:perf-evidence:coding-runtime",
      "npm run check:perf-evidence:editor",
      "npm run check:perf-evidence:workspace",
    ]) {
      expect(evidenceStep).not.toContain(pin);
    }
    expect(performanceStep).toContain("npm run check:perf-evidence\n");
    expect(ci).not.toContain("Validate tool-catalog performance evidence");
    expect(performanceStep).toContain("Upload redacted performance evidence");
    expect(performanceStep).toContain("if-no-files-found: warn");
    expect(performanceStep).not.toContain("always()");
    expect(performanceStep.indexOf("npm run check:perf-evidence")).toBeLessThan(
      performanceStep.indexOf("Upload redacted performance evidence"),
    );
  });

  it("keeps Keiko native warnings strict while treating MSVC SDK headers as external", () => {
    expect(windowsNativeQuality).toContain('"/nologo", "/std:c17", "/W4", "/WX", "/analyze"');
    expect(windowsNativeQuality).toContain('"/external:env:INCLUDE", "/external:W0"');
    expect(windowsNativeQuality).toContain("$env:CAExcludePath = $env:INCLUDE");
    expect(windowsNativeQuality).toContain("MSVC INCLUDE environment is required");
  });

  it("keeps the Windows launcher path and command buffers off the process stack", () => {
    expect(windowsLauncher).toContain("HeapAlloc(heap, HEAP_ZERO_MEMORY");
    expect(windowsLauncher).toContain("free_launcher_buffers(buffers)");
    expect(windowsLauncher).not.toContain("wchar_t root[32768]");
    expect(windowsLauncher).not.toContain("wchar_t command[98304]");
  });

  it("binds every Linux proof source to the binary its own cc command builds and runs", () => {
    // linux-x64 shipped a POSIX path written against Darwin and never compiled: the release tag run
    // died on <CommonCrypto/CommonDigest.h>. macOS and Windows had always compiled the sha256 and
    // tree-hash proofs beside the launcher test; Linux compiled only the launcher test, which is why
    // a header with no Linux branch reached a tag unnoticed.
    //
    // Independent substring checks would not prove this: one source could be compiled into all three
    // binary names while the other two names survive only in comments, and the omitted proofs would
    // never run. Each pair is therefore read out of ONE cc invocation, and the negative cases below
    // prove a substituted or commented-out source is rejected.
    expect(linuxProofPairs(linuxPortableLauncher)).toEqual(EXPECTED_LINUX_PROOFS);
    for (const { output } of EXPECTED_LINUX_PROOFS) {
      expect(linuxPortableLauncher).toContain(`\n"$scratch/${output}"\n`);
    }
  });

  it("rejects a Linux proof whose source is substituted into another binary's command", () => {
    const substituted = linuxPortableLauncher.replace(
      "keiko-portable-tree-hash.test.c",
      "keiko-portable-launcher.test.c",
    );
    expect(substituted).not.toBe(linuxPortableLauncher);
    expect(linuxProofPairs(substituted)).not.toEqual(EXPECTED_LINUX_PROOFS);
  });

  it("rejects a Linux proof whose source line is commented out", () => {
    const commented = linuxPortableLauncher.replace(
      '  "$root/native/portable-launcher/keiko-portable-sha256.test.c" \\\n',
      "",
    );
    expect(commented).not.toBe(linuxPortableLauncher);
    expect(linuxProofPairs(commented)).not.toEqual(EXPECTED_LINUX_PROOFS);
  });

  it("keeps the portable crypto and rename paths from assuming Apple again", () => {
    // The header used to branch `_WIN32` / `#else`, so "not Windows" silently meant macOS.
    expect(portableSha256).toContain("#elif defined(__APPLE__)");
    expect(portableSha256).toContain("CommonCrypto/CommonDigest.h");
    // ADR-0121 names renameat2 as the reviewed Linux primitive; the call sites must route through
    // the guarded helpers rather than calling the Darwin syscall directly.
    expect(updateCoordinator).toContain("keiko_coordinator_exchange_at");
    expect(updateCoordinator).toContain("keiko_coordinator_relocate_at");
    expect(updateCoordinator).toContain("RENAME_EXCHANGE");
    expect(updateCoordinator).toContain("RENAME_NOREPLACE");
    const directDarwinCalls = updateCoordinator
      .split("\n")
      .filter((line) => line.includes("renameatx_np(")).length;
    expect(directDarwinCalls).toBe(2);
  });

  it("compiles and runs the native setup-bootstrap under the strict native quality bar (#2992)", () => {
    // The setup bootstrap that replaced IExpress must be held to /W4 /WX /analyze and its behavior
    // test must actually execute — dropping either from the native quality gate fails this pin.
    expect(windowsNativeQuality).toContain("native/setup-bootstrap/keiko-setup-bootstrap.c");
    expect(windowsNativeQuality).toContain(
      "native/setup-bootstrap/keiko-setup-bootstrap.windows.test.c",
    );
    expect(windowsNativeQuality).toContain("Windows setup-bootstrap behavior verification failed");
    expect(windowsNativeQuality).toContain('/DKEIKO_SETUP_TARGET="windows-x64"');
  });

  it("keeps the #2992 security invariants in the native setup bootstrap", () => {
    // These are the three properties that close the IExpress /C: signature-laundering class. Each
    // is pinned here so it cannot be silently removed from the signed installer without a red gate.
    // 1. Loader hardening: System32 is preferred, the CWD/same-directory is not (DLL planting).
    expect(setupBootstrapSource).toContain(
      "SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)",
    );
    expect(setupBootstrapSource).toContain('SetDllDirectoryW(L"")');
    // 2. Closed argument allowlist — /quiet or /Q only, everything else rejected with code 87.
    expect(setupBootstrapSource).toContain('_wcsicmp(arg, L"/quiet") == 0');
    expect(setupBootstrapSource).toContain('_wcsicmp(arg, L"/Q") == 0');
    expect(setupBootstrapSource).toContain("KEIKO_EXIT_BAD_ARGUMENT = 87");
    // 3. Payload bound to the baked digest, and tar resolved from System32 (never PATH).
    expect(setupBootstrapSource).toContain("KEIKO_SETUP_PAYLOAD_SHA256_HEX");
    expect(setupBootstrapSource).toContain("BCRYPT_SHA256_ALGORITHM");
    expect(setupBootstrapSource).toContain("GetSystemDirectoryW");
  });

  it("keeps the staged Windows runtime supervisor out of its writable DLL search path", () => {
    expect(windowsNativeQuality).toContain("MSVC runtime-supervisor quality analysis failed");
    expect(windowsNativeQuality).toContain("build-runtime-supervisor.mjs");
    expect(runtimeSupervisorSource).toContain(
      "SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32)",
    );
    expect(runtimeSupervisorSource).toContain('SetDllDirectoryW(L"")');
  });

  it("pins the PKCS assembly required by the RFC3161 analyzer build", () => {
    // KEIKO-0892: net8.0-windows (not the OS-agnostic net8.0) is required so CA1416 recognizes the
    // four unannotated crypt32.dll P/Invoke sites in windows-portable-rfc3161.cs as
    // platform-restricted, adding a project-level defense-in-depth layer alongside the
    // orchestration-level Windows-only enforcement (PowerShell caller name + runner.os gate).
    expect(windowsRfc3161QualityProject).toContain(
      "<TargetFramework>net8.0-windows</TargetFramework>",
    );
    expect(windowsRfc3161QualityProject).not.toContain("<TargetFramework>net8.0</TargetFramework>");
    expect(windowsRfc3161QualityProject).toContain(
      '<PackageReference Include="System.Security.Cryptography.Pkcs" Version="10.0.16" />',
    );
    // GHSA-jhxf-6qff-p2jg: the lock must resolve the same PKCS version the project requests, so
    // its transitive Microsoft.Bcl.Cryptography never stays on a release the advisory names.
    const lock = JSON.parse(
      readFileSync(resolve(repoRoot, "scripts/native-quality/packages.lock.json"), "utf8"),
    );
    const graph = lock.dependencies["net8.0-windows7.0"];
    expect(graph["System.Security.Cryptography.Pkcs"]).toMatchObject({
      type: "Direct",
      requested: "[10.0.16, )",
      resolved: "10.0.16",
    });
    expect(graph["Microsoft.Bcl.Cryptography"].resolved).toBe("10.0.16");
  });

  it("commits the RFC3161 NuGet lock the analyzer restore is required to honor", () => {
    expect(existsSync(resolve(repoRoot, "scripts/native-quality/packages.lock.json"))).toBe(true);
    expect(windowsRfc3161QualityProject).toContain(
      "<RestorePackagesWithLockFile>true</RestorePackagesWithLockFile>",
    );
    const rfc3161Build = windowsNativeQuality.slice(
      windowsNativeQuality.indexOf("dotnet build $project"),
      windowsNativeQuality.indexOf('throw ".NET analyzer quality build failed"'),
    );
    const activeBuild = rfc3161Build
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(activeBuild).toContain('"-p:RestoreLockedMode=true"');
  });

  it("fails when the RFC3161 build invocation drops locked restore", () => {
    const rfc3161Build = windowsNativeQuality.slice(
      windowsNativeQuality.indexOf("dotnet build $project"),
      windowsNativeQuality.indexOf('throw ".NET analyzer quality build failed"'),
    );
    const weakened = rfc3161Build.replace('"-p:RestoreLockedMode=true"', "");
    const activeBuild = weakened
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(activeBuild).not.toContain('"-p:RestoreLockedMode=true"');
  });

  it("keeps the Windows RFC3161 boundary namespaced and P/Invoke resolution constrained", () => {
    expect(windowsRfc3161Source).toContain("namespace Keiko.Portable;");
    expect(windowsRfc3161Source).toContain("IReadOnlyList<X509Certificate2> Certificates");
    expect(
      windowsRfc3161Source.match(
        /\[DefaultDllImportSearchPaths\(DllImportSearchPath\.System32\)\]/gu,
      ),
    ).toHaveLength(4);
    expect(windowsRfc3161Source).not.toMatch(/catch\s*\{/gu);
  });

  it("pins every Node workflow lane to the governed Node.js and npm toolchain", () => {
    const texts = GOVERNED_RUNTIME_WORKFLOWS.map((path) =>
      readFileSync(resolve(repoRoot, path), "utf8"),
    );
    const runtimeWorkflows = texts.join("\n");
    const counts = texts.map((text) => governedPinCounts(text));
    // Independent of the generated inventory: every governed workflow keeps at least one Node setup
    // and verifies each one, so a workflow that loses both its setup and its check fails here even
    // after the inventory is regenerated.
    for (const [index, entry] of counts.entries()) {
      const pins = entry.fixedPins + entry.basePins;
      expect(pins, GOVERNED_RUNTIME_WORKFLOWS[index]).toBeGreaterThan(0);
      expect(entry.verifications, GOVERNED_RUNTIME_WORKFLOWS[index]).toBe(pins);
    }
    const total = (field) => counts.reduce((sum, entry) => sum + entry[field], 0);
    expect(
      counts.flatMap((entry, index) =>
        Array(entry.basePins).fill(GOVERNED_RUNTIME_WORKFLOWS[index]),
      ),
    ).toEqual([".github/workflows/ci.yml", ".github/workflows/ci-simple.yml"]);
    const nodeSetupCount = total("fixedPins") + total("basePins");
    const verificationCount = total("verifications");
    // The pins are recorded per workflow in docs/qa/workflow-node-lanes.generated.json instead of a
    // hand-kept total: a lane appearing or disappearing changes that file by workflow name, and
    // `npm run verify:generated` fails until it is regenerated and reviewed.
    const recordedPins = readWorkflowNodeLanes(repoRoot).governedRuntimePins;
    expect(governedRuntimePins(repoRoot)).toEqual(recordedPins);
    expect(nodeSetupCount).toBe(Object.values(recordedPins).reduce((sum, pins) => sum + pins, 0));
    expect(nodeSetupCount).toBeGreaterThan(0);
    expect(verificationCount).toBe(nodeSetupCount);
    expect(runtimeWorkflows).not.toMatch(/node-version: "(?:22|24)\./u);
    expect(ci).not.toContain("RUNTIME_QUALIFICATION_RESULT");
  });

  it("executes typecheck, build, and install smokes on Linux, macOS, and Windows", () => {
    const start = ci.indexOf("  cross-platform-smoke:");
    const end = ci.indexOf("\n  firefox-smoke:", start);
    const crossPlatform = ci.slice(start, end);
    expect(crossPlatform).toContain(
      "fromJSON(needs.verified-tree.outputs.plan-os || needs.change-scope.outputs.cross-platform-os)",
    );
    // #4810: the Linux leg is gone; macOS and Windows keep their own typecheck, Linux's is Core
    // quality's single one.
    expect(crossPlatform).toContain("Typecheck the complete package graph");
    const coreTypecheck = parse(ci).jobs["core-quality"].steps.filter(
      (step) => step.run === "npm run typecheck",
    );
    expect(coreTypecheck).toHaveLength(1);
    // #4855: the typecheck runs once per OS. #4931: the macOS one runs in the macos-arm64 leg of
    // portable-secure-read, a job that never leaves that leg out.
    const typecheckOf = (id) =>
      parse(ci).jobs[id].steps.filter((step) => step.run === "npm run typecheck");
    expect(typecheckOf("cross-platform-smoke").map((step) => step.if)).toEqual([WINDOWS_FULL_LEG]);
    expect(typecheckOf("portable-secure-read").map((step) => step.if)).toEqual([
      "env.PROVEN != 'true' && env.OURS != 'true' && matrix.platform_target == 'macos-arm64'",
    ]);
    const secureRead = parse(ci).jobs["portable-secure-read"];
    expect(secureRead["continue-on-error"]).toBeUndefined();
    for (const step of secureRead.steps) expect(step["continue-on-error"]).toBeUndefined();
    expect(crossPlatform).toContain("- name: Build");
    expect(crossPlatform).toContain("Installable-package smoke with native optional dependencies");
    expect(crossPlatform).toContain("Verify productive native sources on macOS");
    expect(crossPlatform).not.toContain("npm test");
  });

  it("keeps Windows in the full cross-platform proof instead of a slim side job", () => {
    const start = ci.indexOf("  cross-platform-smoke:");
    const end = ci.indexOf("\n  firefox-smoke:", start);
    const crossPlatform = ci.slice(start, end);
    expect(ci).not.toContain("windows-cross-platform-smoke");
    expect(crossPlatform).toContain(
      "fromJSON(needs.verified-tree.outputs.plan-os || needs.change-scope.outputs.cross-platform-os)",
    );
    expect(crossPlatform).toContain("npm run typecheck");
    expect(crossPlatform).toContain("npm run build");
    expect(crossPlatform).toContain("npm run prepare:bin");
    expect(crossPlatform).toContain("npm run build:ui");
    expect(crossPlatform).toContain("npm run smoke:install");
    expect(crossPlatform).toContain("Smoke the Windows setup bootstrap");
  });

  // #4931: the Windows `full` leg runs no install smoke, so it builds nothing only a smoke reads.
  it("prepares the install smokes in exactly the legs that run one", () => {
    const { steps } = parse(ci).jobs["cross-platform-smoke"];
    for (const command of ["build:ui", "provision:smoke"]) {
      const prepared = steps.filter((step) => step.run === `npm run ${command}`);
      expect(
        prepared.map((step) => step.if),
        command,
      ).toEqual(["env.OURS != 'true' && (runner.os != 'Windows' || matrix.leg != 'full')"]);
    }
  });

  // #4855: Windows runs its two installable smokes as parallel legs. Each OS keeps exactly one
  // `full` leg, the install legs exist only on Windows, and every smoke runs exactly once per OS.
  it("splits the cross-platform smoke legs without duplicating or dropping a proof", () => {
    const job = parse(ci).jobs["cross-platform-smoke"];
    expect(job.strategy.matrix.os).toBe(
      "${{ fromJSON(needs.verified-tree.outputs.plan-os || needs.change-scope.outputs.cross-platform-os) }}",
    );
    expect(job.strategy.matrix.leg).toEqual(["full", "install", "install-optional"]);
    expect(job.strategy.matrix.include).toBeUndefined();
    // docs/qa/hotfix-lane.md: change scope names the excluded legs. Every run but an admitted
    // hotfix gets the full split below; a hotfix keeps the macOS proof and the Windows install leg.
    expect(job.strategy.matrix.exclude).toBe(
      "${{ fromJSON(needs.verified-tree.outputs.plan-exclude || '{}')['cross-platform-smoke'] || fromJSON(needs.verified-tree.outputs.proven-legs || '{}')['cross-platform-smoke'] || fromJSON(needs.change-scope.outputs.cross-platform-exclude) }}",
    );
    const scope = parse(ci).jobs["change-scope"].outputs["cross-platform-exclude"];
    const [, hotfixExclude, fullExclude] =
      /^\$\{\{ steps\.hotfix\.outputs\.hotfix-lane == 'true' && '(.+)' \|\| '(.+)' \}\}$/u.exec(
        scope,
      ) ?? [];
    const legsOf = (exclude, os) =>
      job.strategy.matrix.leg.filter(
        (leg) => !JSON.parse(exclude).some((rule) => rule.os === os && rule.leg === leg),
      );
    expect(JSON.parse(fullExclude)).toEqual([
      { os: "macos-latest", leg: "install" },
      { os: "macos-latest", leg: "install-optional" },
    ]);
    expect(legsOf(fullExclude, "macos-latest")).toEqual(["full"]);
    expect(legsOf(fullExclude, "windows-latest")).toEqual(["full", "install", "install-optional"]);
    expect(legsOf(hotfixExclude, "macos-latest")).toEqual(["full"]);
    expect(legsOf(hotfixExclude, "windows-latest")).toEqual(["install"]);
    const smoke = (command) => job.steps.find((step) => step.run === command);
    expect(smoke("npm run smoke:install").if).toBe(
      "env.OURS != 'true' && ((matrix.leg == 'install' && runner.os == 'Windows') || (matrix.leg == 'full' && runner.os != 'Windows'))",
    );
    expect(smoke("npm run smoke:install:optional").if).toBe(
      "env.OURS != 'true' && ((matrix.leg == 'install-optional' && runner.os == 'Windows') || (matrix.leg == 'full' && runner.os != 'Windows'))",
    );
    const label = (step) => step.name ?? step.uses ?? step.run;
    for (const step of job.steps) expect(step["continue-on-error"], label(step)).toBeUndefined();
    // The Windows install legs work on the fast drive, from the seeding of the smoke on.
    const fastDrive = job.steps.findIndex((step) => String(step.run).includes("TEMP=%s"));
    expect(job.steps[fastDrive]).toMatchObject({
      if: "runner.os == 'Windows' && matrix.leg != 'full'",
      shell: "bash",
      run: `printf 'TEMP=%s\\nTMP=%s\\n' "$RUNNER_TEMP" "$RUNNER_TEMP" >> "$GITHUB_ENV"`,
    });
    for (const command of ["provision:smoke", "smoke:install", "smoke:install:optional"]) {
      const index = job.steps.findIndex((step) => step.run === `npm run ${command}`);
      expect(index, command).toBeGreaterThan(fastDrive);
    }
    const windowsOnly = job.steps.filter(
      (step, index) =>
        index !== fastDrive &&
        !String(step.run).startsWith("npm run smoke:install") &&
        String(step.if).includes("runner.os == 'Windows'"),
    );
    expect(windowsOnly.length).toBeGreaterThan(10);
    const updates = windowsOnly.filter((step) => step.run?.includes("npm run lab:upgrade"));
    expect(updates).toHaveLength(1);
    for (const step of windowsOnly) {
      const upgrade =
        "needs.verified-tree.outputs.ci-plan == 'Version cut' && matrix.leg == 'install' && runner.os == 'Windows'";
      expect(step.if, label(step)).toBe(step === updates[0] ? upgrade : WINDOWS_FULL_LEG);
    }
    // A step without a condition runs in every leg, so it must be shared setup, never a proof
    // that belongs to one OS: such a step would run three times on Windows.
    for (const step of job.steps.filter((candidate) => candidate.if === undefined)) {
      expect(label(step), "unconditional step names an OS").not.toMatch(/Windows|macOS/u);
    }
  });

  for (const command of REQUIRED_CI_COMMANDS) {
    it(`ci.yml wires \`${command}\``, () => {
      expect(ci.includes(command), `\`${command}\` is not run by any ci.yml job`).toBe(true);
    });
  }

  it("publishes the canonical Editor bundle inventory after the required freshness step fails", () => {
    const job = parse(ci).jobs["build-scan-sbom-smoke"];
    const gate = job.steps.find((step) => step.id === "editor-release-evidence");
    const report = job.steps.find((step) => step.id === "editor-release-evidence-artifact");
    const upload = job.steps.find((step) => step.with?.name?.startsWith("editor-bundle-evidence-"));

    expect(gate).toMatchObject({ run: "npm run check:editor-release-evidence" });
    expect(gate).not.toHaveProperty("if");
    expect(gate).not.toHaveProperty("continue-on-error");
    expect(job).not.toHaveProperty("continue-on-error");
    expect(report?.if).toBe(
      "${{ failure() && steps.editor-release-evidence.outcome == 'failure' }}",
    );
    expect(report?.run).toContain("measureReleaseEvidence(process.cwd())");
    expect(upload).toMatchObject({
      if: "${{ failure() && steps.editor-release-evidence-artifact.outcome == 'success' }}",
      with: { path: "${{ runner.temp }}/1209-bundle-evidence.json" },
    });
  });

  it("retains updater UI evidence after the packaged checks and keeps freshness required", () => {
    const { jobs } = parse(ci);
    const steps = jobs["build-scan-sbom-smoke"].steps;
    const packaged = steps.findIndex((step) => step.with?.name === "workspace-sboms-cyclonedx");
    const verification = steps.findIndex((step) => step.id === "updater-ui-evidence-drift");
    const capture = steps.findIndex((step) => step.id === "updater-ui-evidence-capture");
    const upload = steps.findIndex((step) => step.with?.name?.startsWith("updater-ui-evidence-"));

    expect(packaged).toBeGreaterThan(-1);
    expect(verification).toBeGreaterThan(packaged);
    expect(capture).toBeGreaterThan(verification);
    expect(upload).toBeGreaterThan(capture);
    expect(steps[verification].if).toContain("steps.packaged-assets.outcome == 'success'");
    // #4810: this is the single freshness gate, on every event; only the capture is PR-only.
    expect(steps[verification].if).not.toContain("github.event_name");
    expect(steps[verification]).not.toHaveProperty("continue-on-error");
    expect(steps[capture].if).toContain("github.event_name == 'pull_request'");
    expect(steps[capture].if).toContain(
      "steps.updater-ui-evidence-drift.outputs.capture == 'true'",
    );
    expect(steps[capture].run).toMatch(/^npm run test:e2e:update-ui-1696$/mu);
    expect(steps[upload]).toMatchObject({
      if: "${{ !cancelled() && steps.updater-ui-evidence-capture.outcome == 'success' }}",
      with: {
        path: "test-results/e2e-evidence/design-system/evidence/3405",
        "if-no-files-found": "error",
      },
    });
    const fail = steps.findIndex((step) => step.name === "Fail on drifted updater UI evidence");
    expect(fail).toBeGreaterThan(upload);
    expect(steps[fail].if).toBe(
      "${{ !cancelled() && steps.updater-ui-evidence-drift.outputs.capture == 'true' }}",
    );
    expect(steps[fail].run).toMatch(/^\s*exit 1$/mu);
    const freshnessRuns = Object.values(jobs).flatMap((job) =>
      (job.steps ?? []).filter((step) => step.run?.includes("npm run check:update-ui-evidence")),
    );
    expect(freshnessRuns).toEqual([steps[verification]]);
  });

  it("keeps the replacement quality gates in required ci", () => {
    const aggregate = ci.slice(ci.indexOf("  ci:"), ci.indexOf("\n  build-scan-sbom-smoke:"));
    expect(aggregate).toContain("      - semantic-duplication");
    expect(ci).not.toContain("npm run check:qodo-config");
  });

  // GEN-SYNTH-COVERAGE-003: the root suite intentionally excludes keiko-ui (235 files) — they run in
  // jsdom under a dedicated config + CI job. Pin BOTH facts so the exclusion can never become silent
  // (headline suite drops UI) NOR unenforced (UI job removed).
  it("documents the intentional keiko-ui exclusion from the headline root suite", () => {
    expect(rootVitestConfig).toContain("packages/keiko-ui/**");
  });

  // Issue #2705 / ADR-0158 D4: the pin is relocated and tightened rather than dropped. Before, the
  // UI suite ran twice — once in `coverage-ui`, once in `ui` — and the second run's ratchet judged a
  // summary no other step ever read. "The UI job was removed" is still caught (count 0 fails), and
  // "the UI suite is measured twice again" is now caught too (count 2 fails), which the previous
  // `toContain` could not see. The ratchet half of the pin moved to the consolidated evaluation,
  // asserted directly against its arguments below.
  const runLineCount = (command) =>
    ci.split("\n").filter((line) => line.trim() === `run: ${command}`).length;

  it("measures each coverage suite exactly once per run", () => {
    expect(ci.match(/^\s*run: npm run test:coverage:ui(?: -- .*|)$/gmu)).toHaveLength(1);
    // #4288: the script suite is sharded; its one measuring line is the shard command and its one
    // reassembly line is the merge. The unsharded entry point stays a local-only command.
    const runLinesStartingWith = (prefix) =>
      ci.split("\n").filter((line) => line.trim().startsWith(`run: ${prefix}`)).length;
    expect(runLinesStartingWith("npm run test:coverage:scripts:shard")).toBe(1);
    expect(runLineCount("npm run test:coverage:scripts:merge")).toBe(1);
    expect(runLineCount("npm run test:coverage:scripts")).toBe(0);
    expect(runLineCount("npm run check:coverage:quality")).toBe(1);
  });

  it("keeps the strict release lines targets inside the one consolidated evaluation", () => {
    const consolidated = rootManifest.scripts["check:coverage:quality"];
    expect(consolidated).toContain("--release-target keiko-ui=88");
    expect(consolidated).toContain("--release-target keiko-cli=87");
    expect(consolidated).toContain("--all-metrics");
    expect(consolidated).toContain("--enforce-file-floors");
  });

  it("keeps the supported UI compiler and TypeScript 7 compatibility check separate", () => {
    expect(uiManifest.devDependencies.typescript).toBe("5.9.3");
    expect(uiManifest.scripts.typecheck).toBe("tsc --noEmit");
    expect(uiManifest.scripts["typecheck:native"]).toContain(
      "node ../../node_modules/@typescript/native/bin/tsc",
    );
    expect(ci).toContain("npm run typecheck:native --workspace @oscharko-dev/keiko-ui");
  });

  it("machine-pins the HTML manual release evidence gate matrix (AUDIT-E1858-002)", () => {
    expect(htmlManualReleaseEvidence).toContain("## Required vs advisory gates");
    for (const gate of REQUIRED_HTML_MANUAL_RELEASE_GATES) {
      expect(htmlManualReleaseEvidence, `${gate} must stay listed in release evidence`).toContain(
        gate,
      );
    }
    for (const fixtureId of HTML_MANUAL_FIXTURE_IDS) {
      expect(
        htmlManualReleaseEvidence,
        `${fixtureId} must stay represented in release evidence`,
      ).toContain(fixtureId);
    }
    expect(htmlManualReleaseEvidence).not.toContain("not a machine-enforced artifact");
  });

  // GEN-TEST-E2E-005: the previously-orphaned editor/git/LK suites must stay wired into a scheduled
  // workflow so they cannot silently rot again.
  it("schedules the extended e2e workflow", () => {
    expect(extendedE2e).toMatch(/on:\s*[\s\S]*schedule:/u);
  });

  for (const suite of REQUIRED_EXTENDED_SUITES) {
    it(`e2e-extended.yml runs \`${suite}\``, () => {
      expect(extendedE2e.includes(suite), `${suite} is not wired into e2e-extended.yml`).toBe(true);
    });
  }
});

describe("native host regression coverage", () => {
  // The runner works as the built-in Administrator, for which the ownership cases are skipped (ADR-0182 D8).
  it("runs the Windows script-rule suite as the runner's account and as a standard one", () => {
    const suite = "packages/keiko-security/src/windows-constrained-language.windows.real.test.ts";
    const runs = parse(ci)
      .jobs["cross-platform-smoke"].steps.filter((step) => String(step.run).includes(suite))
      .map(({ name: _name, ...step }) => step);
    // Whole steps, so nothing such as `continue-on-error` can be added unseen.
    expect(runs).toEqual([
      { if: WINDOWS_FULL_LEG, run: `node node_modules/vitest/vitest.mjs run ${suite}` },
      {
        if: WINDOWS_FULL_LEG,
        shell: "powershell",
        run: `./scripts/testing/run-windows-suite-as-standard-account.ps1 -Suite ${suite}`,
      },
    ]);
  });

  it("runs the environment-sensitive suites in the existing cross-platform matrix", () => {
    const start = ci.indexOf("\n  cross-platform-smoke:");
    const end = ci.indexOf("\n  firefox-smoke:", start);
    const job = ci.slice(start, end);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const step = job.slice(
      job.indexOf("      - name: Verify local paths, timezone and runtime selection on this OS"),
      job.indexOf("      - name: Build\n"),
    );
    expect(step).toContain("TZ: Europe/Berlin");
    expect(step).toContain("node node_modules/vitest/vitest.mjs run");
    // Every OS has exactly one `full` leg, which owns this suite (#4855).
    expect(step).toContain("        if: env.OURS != 'true' && matrix.leg == 'full'\n");
    expect(step.match(/^ {8}if:/gmu)).toHaveLength(1);
    for (const path of [
      "packages/keiko-server/src/knowledge-chat-turn.test.ts",
      "packages/keiko-server/src/editor/verificationRuntimeTarget.test.ts",
      "packages/keiko-memory-capture/src/salience.test.ts",
      "packages/keiko-memory-capture/src/intent-explicit-stated-end.test.ts",
      "packages/keiko-git/src/git-executable.test.ts",
      "packages/keiko-sandbox/src/native-build-toolchain.test.ts",
      "scripts/__tests__/host-executable.test.mjs",
      "scripts/__tests__/host-npm-invocation.test.mjs",
      "scripts/__tests__/check-activity-log.test.mjs",
    ])
      expect(step).toContain(path);
    const provision = job.indexOf("run: npm run provision:usearch");
    expect(provision).toBeGreaterThan(-1);
    expect(provision).toBeLessThan(job.indexOf(step));
  });
});

describe("secret-scanning queue credential custody", () => {
  it("reads alerts only through the dev-bound environment secret and keeps the job token narrow", () => {
    expect(secretScanningQueueWorkflow).toMatch(/^permissions: \{\}$/mu);
    expect(secretScanningQueueWorkflow).toMatch(
      /^ {4}environment: \{ name: secret-scanning-read, deployment: false \}$/mu,
    );
    expect(secretScanningQueueWorkflow).toMatch(
      /^ {4}permissions:\n {6}contents: read\n {6}issues: write\n {4}steps:$/mu,
    );
    const credentialUses = secretScanningQueueWorkflow.match(/secrets\.[A-Z_]+/gu) ?? [];
    expect(credentialUses).toEqual(["secrets.SECRET_SCANNING_READ_TOKEN", "secrets.GITHUB_TOKEN"]);
    expect(secretScanningQueueWorkflow).not.toMatch(/security-events:/u);
  });
});
