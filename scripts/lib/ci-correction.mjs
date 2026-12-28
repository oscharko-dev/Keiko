// Only reviewed inputs with no product effect belong here. The package suites build and
// exercise the whole server. Script tests also inventory the working tree. Neither can
// generally borrow a verdict for another test. Every gate over the PR range stays live.
const inputs = new Map([
  [
    "packages/keiko-server/src/coding-runtime/opencodeNativeQualification.real.test.ts",
    "server-test",
  ],
  ["scripts/__tests__/compile-c.test.mjs", "script-test"],
  ["scripts/__tests__/coordinator-child-cleanup.test.mjs", "script-test"],
  ["scripts/__tests__/coordinator-owned-wait.test.mjs", "script-test"],
  ["scripts/__tests__/macos-native-boundary-workflow.test.mjs", "script-test"],
  ["scripts/__tests__/macos-runtime-monitor-event-stream.test.mjs", "script-test"],
  ["scripts/__tests__/macos-supervisor-cleanup.test.mjs", "script-test"],
  ["scripts/__tests__/macos-supervisor-owned-wait.test.mjs", "script-test"],
  ["scripts/__tests__/macos-system-extension-manager.test.mjs", "script-test"],
  ["scripts/__tests__/windows-resume-deadline.test.mjs", "script-test"],
  ["tests/e2e/coding-workbench-work-in-busy.spec.ts", "browser"],
  [
    "packages/keiko-server/src/coding-runtime/productionOpenCodeBackend.functional.test.ts",
    "server-test",
  ],
  ["scripts/__tests__/opencode-runtime-approval.test.mjs", "script-test"],
  ["scripts/__tests__/support/compile-c.mjs", "script-test"],
  ["scripts/__tests__/support/macos-owned-wait-fixture.mjs", "script-test"],
  ["scripts/lib/customer-shape-evidence.mjs", "windows-qualification"],
  ["scripts/testing/qualify-opencode-windows-candidate.mjs", "windows-qualification"],
]);

// Keys are workflow ids. A missing declaration, or a path absent from the table, means run.
const browser = ["browser"];
const native = ["windows-qualification", "server-test"];
export const policy = Object.freeze({
  // Branch, admission, scan and aggregation bind the current event or complete history.
  "plan-checks": null,
  "protected-branch-gate": null,
  "change-scope": null,
  "measurement-records": null,
  "verified-tree": null,
  "hotfix-lane": null,
  "secret-scan": null,
  ci: null,
  "sbom-provenance": null,
  // Tree-wide or range-based checks and their scheduling dependencies.
  "semantic-duplication": null,
  "core-quality": null,
  "repository-lint": null,
  "sonar-early": null,
  "sonar-rules-engine": null,
  "coverage-first": null,
  "coverage-scripts": null,
  "coverage-sonar": null,
  "build-scan-sbom-smoke": null,
  // Local proofs are tree-specific. They never travel across corrections.
  "mac-coverage": null,
  "mac-proof": null,
  "mac-smoke-proof": null,
  // The UI suite sees the UI and its contracts. Package tests can read e2e fixtures
  // and server files. The script-only fixtures are private to the script suite.
  "coverage-ui": [],
  "coverage-packages": ["browser", "server-test", "windows-qualification"],
  // All browser engines see browser tests, including their shared setup.
  "firefox-smoke": browser,
  "webkit-smoke": browser,
  ui: browser,
  "ui-journeys": browser,
  // Windows full runs the candidate script and its evidence adapter. Package
  // installation and secure-read consume neither. Mac legs require fresh proof.
  "portable-secure-read": [],
  "cross-platform-smoke": native,
});

export function knownCorrectionInputs(paths) {
  return paths.length > 0 && paths.every((path) => inputs.has(path));
}

export function affected(job, paths, table = policy) {
  const reads = table[job];
  if (!Array.isArray(reads) || !Array.isArray(paths) || paths.length === 0) return true;
  return paths.some((path) => {
    const kind = inputs.get(path);
    return kind === undefined || reads.includes(kind);
  });
}

function freshMac(leg) {
  return leg?.os === "macos-latest" || leg?.platform_target === "macos-arm64";
}
function eligible(job, leg, paths) {
  if (freshMac(leg)) return false;
  if (job === "cross-platform-smoke" && leg?.leg !== "full")
    return affected("portable-secure-read", paths) === false;
  return !affected(job, paths);
}

// Stop at the first real measurement of a leg. Only a skip may lead us back to
// its producer. A newer failure must not be hidden by an earlier green rerun.
export function selectCorrections(entries, candidates) {
  const pending = new Map(entries.map((entry) => [entry.name, entry]));
  const sources = new Map();
  for (const { run, paths, results } of candidates) {
    for (const [name, { job, leg }] of pending) {
      if (!eligible(job, leg, paths)) {
        pending.delete(name);
        continue;
      }
      const result = results.get(name);
      if (result === "skipped" || result === undefined) continue;
      pending.delete(name);
      if (result === "success") sources.set(name, run);
    }
  }
  return sources;
}
// The successful resolver step records the exact producer for each omitted job.
// Coverage is handled separately on dev, which also needs the actual files.
export function receipt(entries, sources) {
  return [...new Set(sources.values())]
    .map((run) => {
      const indices = entries.flatMap(({ name }, index) =>
        sources.get(name) === run ? [index] : [],
      );
      return [run.id, ...indices].join(".");
    })
    .join(",");
}

export function recordsOf(jobs) {
  const resolver = jobs.get("Verified tree");
  if (resolver?.conclusion !== "success") return [];
  return (resolver.steps ?? [])
    .filter((step) => step.conclusion === "success")
    .map((step) => step.name);
}

export function inheritMeasurements(entries, current, previous, indices) {
  for (const index of indices) {
    const entry = entries[index];
    if (
      !entry ||
      entry.job.startsWith("coverage-") ||
      freshMac(entry.leg) ||
      !Array.isArray(policy[entry.job])
    )
      continue;
    const state = current.get(entry.name);
    if (state !== undefined && state !== "skipped") continue;
    if (previous.get(entry.name) === "success") current.set(entry.name, "success");
  }
}
