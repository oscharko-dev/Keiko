// The job classification and the actions form one decision table. The workflow
// still owns event eligibility, runner labels and its executable matrix.
import { knownCorrectionInputs } from "./ci-correction.mjs";
const columns = "A Q S P U C B W M T N".split(" ");
const labels = [
  "Change",
  "Admission",
  "Quality",
  "Scripts",
  "Packages",
  "UI",
  "Coverage",
  "Build",
  "Windows",
  "Mac",
  "Release",
  "Control",
];

// The four path-only rows are positive contracts. Setup, implementation
// sources, fixtures with consumers and selectors stay full until classified.
const BOOK =
  /^(?:README|CONTRIBUTING|CHANGELOG)\.md$|^docs\/(?!release\/|qa\/test-concept\.md$)[A-Za-z0-9._/-]+\.md$/u;
const INTEGRATION_FIXTURE =
  /(?:\.real\.test\.|\.native\.test\.|\.e2e\.test\.|\.windows-lab\.test\.|\.sandbox\.test\.|\/fixtures\/|\/opencodeNative|\/coding-runtime\/.*Qualification)/u;
const PACKAGE_SPEC = /^packages\/keiko-(?!ui\/)[a-z0-9-]+\/src\/[A-Za-z0-9_./-]+\.test\.ts$/u;
const EDITOR_SPEC = /^packages\/keiko-editor\/src\/[A-Za-z0-9_./-]+\.test\.tsx$/u;
const SCRIPT_SPEC = /^scripts\/__tests__\/[A-Za-z0-9_./-]+\.test\.mjs$/u;
const ROOT_SPEC = /^tests\/(?!fixtures\/|e2e\/|support\/)[A-Za-z0-9_./-]+\.test\.ts$/u;
const UI_SPEC =
  /^packages\/keiko-ui\/(?:src\/(?:app|lib)\/[A-Za-z0-9_./-]+\.test\.tsx?|src\/components\/[A-Za-z0-9_./-]+\.test\.tsx|__tests__\/[A-Za-z0-9_./-]+\.test\.ts)$/u;

const TEST_OWNERS = [PACKAGE_SPEC, EDITOR_SPEC, SCRIPT_SPEC, ROOT_SPEC, UI_SPEC];

export function uiTest(path) {
  return UI_SPEC.test(path);
}

const CLI_LIFECYCLE = "tests/scripts/keiko-script.test.ts";

function ownedTest(path) {
  return (
    path !== CLI_LIFECYCLE &&
    !INTEGRATION_FIXTURE.test(path) &&
    TEST_OWNERS.some((owner) => owner.test(path))
  );
}

const CHECK =
  /^scripts\/(?:check-(?:release-impact|version-consistency|ci-merge-candidate|runtime-toolchain|release-required-workflows)|lib\/release-candidate)\.mjs$/u;
const FLOW = /^\.github\/workflows\/[a-z][a-z0-9-]*\.yml$/u;
const SELECTOR =
  /^(?:scripts\/(?:lib\/)?(?:resolve-|ci-|select-ci-|check-hotfix-lane|check-documentation-only-change)|\.github\/workflows\/(?:ci|workflow-hygiene|workbench-journeys|windows-governed-checks|windows-native-toolchain|portable-assets)\.yml$)/u;

export function forcedMatrix(value) {
  return Boolean(value && value !== "false");
}

export function eventPlan(event) {
  return {
    pull_request: "PR correction",
    push: "Merge to dev",
    schedule: "Night",
    release: "Release",
    tag: "Tag",
  }[event];
}

function workflowInput(path) {
  if (ownedTest(path)) return true;
  return FLOW.test(path) && Object.hasOwn(workflows, path.split("/").at(-1).slice(0, -4));
}

function productKind(active) {
  if (active.includes("docs/release/coding-runtime-npm-packages.json")) return "Coding runtime";
  if (active.some((path) => ["package-lock.json", "package.json"].includes(path)))
    return "Dependency";
  if (active.every((path) => path.startsWith("packages/keiko-ui/src/"))) return "User interface";
  if (active.every((path) => path.startsWith("packages/keiko-contracts/src/")))
    return "Shared package";
  if (active.every((path) => /^packages\/keiko-[a-z0-9-]+\/src\//u.test(path)))
    return "One product package";
  return "Full";
}

// Keep the measurement owners defined by the signed correction proposal.
// They decide which earlier results still apply, including on an opted-in suite.
export function reviewedCorrection(paths) {
  return !paths.some((path) => SELECTOR.test(path)) && knownCorrectionInputs(paths);
}

export function changeKind(paths) {
  if (
    !paths?.length ||
    paths.some(
      (path) => SELECTOR.test(path) || (path.includes(".test.") && INTEGRATION_FIXTURE.test(path)),
    )
  )
    return "Full";
  if (paths.every((path) => BOOK.test(path))) return "Documents only";
  const active = paths.filter((path) => !BOOK.test(path));
  if (active.every((path) => ownedTest(path))) return "Tests only";
  if (active.every((path) => CHECK.test(path) || ownedTest(path))) return "Check scripts";
  if (active.every(workflowInput)) return "Workflow files";
  return productKind(active);
}

export const decisions = {
  "Tests only": [
    "Run diff",
    "Run scoped gates",
    "Run owning checks",
    "Out no product",
    "Out no product",
    "Out no instrument",
    "Out no binary",
    "Out no setup",
    "Out no native",
    "Out no tag",
    "Out daytime",
  ],
  "Documents only": [
    "Run diff",
    "Run scoped gates",
    "Run owning checks",
    "Out no product",
    "Out no product",
    "Out no instrument",
    "Out no binary",
    "Out no setup",
    "Out no native",
    "Out prose",
    "Out daytime",
  ],
  "Check scripts": [
    "Run diff",
    "Run scoped gates",
    "Run owning checks",
    "Out no product",
    "Out no product",
    "Out no instrument",
    "Out no binary",
    "Out no setup",
    "Out no native",
    "Out no tag",
    "Out daytime",
  ],
  "Workflow files": [
    "Run diff",
    "Run scoped gates",
    "Run owning checks",
    "Out no product",
    "Out no product",
    "Out no instrument",
    "Out no binary",
    "Out no setup",
    "Out no native",
    "Out no tag",
    "Out daytime",
  ],
  "One product package": [
    "Run diff",
    "Run source",
    "Run contracts",
    "Run consumers",
    "Run if reached",
    "Run changed lines",
    "Run smoke",
    "Run native",
    "Run local",
    "Out no tag",
    "Out daytime",
  ],
  "Shared package": [
    "Run diff",
    "Run source",
    "Run contracts",
    "Run closure",
    "Run consumers",
    "Run changed lines",
    "Run smoke",
    "Run native",
    "Run local",
    "Out no tag",
    "Out daytime",
  ],
  "User interface": [
    "Run diff",
    "Run source",
    "Run contracts",
    "Run consumers",
    "Run engines",
    "Run changed lines",
    "Run bundle",
    "Run native",
    "Run local",
    "Out no tag",
    "Out daytime",
  ],
  Dependency: [
    "Run lock",
    "Run graph",
    "Run contracts",
    "Run resolution",
    "Run bundle",
    "Run changed lines",
    "Run install",
    "Run install",
    "Run local",
    "Out no tag",
    "Out daytime",
  ],
  "Coding runtime": [
    "Run pins",
    "Run admission",
    "Run contracts",
    "Run runtime",
    "Run journeys",
    "Run changed lines",
    "Run stage",
    "Run native",
    "Run local",
    "Run before ship",
    "Out daytime",
  ],
  "Version cut": [
    "Run release text",
    "Out proven base",
    "Out proven base",
    "Out proven base",
    "Out proven base",
    "Out version data",
    "Run package",
    "Run I only",
    "Out until night",
    "Out until tag",
    "Out daytime",
  ],
  "PR correction": [
    "Run diff",
    "Run range",
    "Run changed tests",
    "Reuse equal inputs",
    "Reuse equal inputs",
    "Run merge",
    "Reuse equal inputs",
    "Reuse equal inputs",
    "Run local",
    "Out no tag",
    "Out daytime",
  ],
  "Merge to dev": [
    "Run identity",
    "Reuse tree",
    "Reuse tree",
    "Reuse tree",
    "Reuse tree",
    "Reuse blobs",
    "Reuse tree",
    "Reuse tree",
    "Out until night",
    "Run plan",
    "Out daytime",
  ],
  Tag: [
    "Run identity",
    "Reuse tree",
    "Reuse tree",
    "Reuse tree",
    "Reuse tree",
    "Reuse tree",
    "Reuse digests",
    "Run receipts",
    "Run receipts",
    "Run attest",
    "Out daytime",
  ],
  Release: [
    "Run owner",
    "Reuse tree",
    "Reuse tree",
    "Reuse tree",
    "Reuse tree",
    "Reuse tree",
    "Reuse assets",
    "Reuse receipts",
    "Reuse receipts",
    "Run publish",
    "Out daytime",
  ],
  Night: [
    "Run freshness",
    "Run full",
    "Run full",
    "Run full",
    "Run full",
    "Run analysis",
    "Run smoke",
    "Run control",
    "Run hosted",
    "Run alignment",
    "Run drift",
  ],
};

const workflows = {
  "ci-health": { report: "N" },
  ci: {
    "plan-checks": "A",
    // Selected by the measurement-record path alone, never by a base plan.
    "measurement-records": "N",
    "protected-branch-gate": "A",
    "change-scope": "A",
    "verified-tree": "A",
    "semantic-duplication": "Q",
    "secret-scan": "A",
    "core-quality": "Q",
    "repository-lint": { 1: "Q", 2: "Q" },
    "sonar-early": "Q",
    "sonar-rules-engine": "Q",
    "mac-coverage": "M",
    "coverage-first": "P",
    "coverage-packages": { 1: "P", 2: "P", 3: "P", 4: "P", 5: "P", 6: "P" },
    "coverage-ui": "U",
    "coverage-scripts": { 1: "S", 2: "S", 3: "S" },
    "coverage-sonar": "C",
    "mac-smoke-proof": "M",
    "mac-proof": "M",
    "portable-secure-read": {
      "linux-x64": "W",
      "windows-x64": "W",
      "macos-arm64": "M",
      "macos-x64": "M",
    },
    "hotfix-lane": "A",
    ci: "A",
    "build-scan-sbom-smoke": "B",
    "cross-platform-smoke": {
      "windows-latest-full": "W",
      "windows-latest-install": "I",
      "windows-latest-install-optional": "W",
      "macos-latest-full": "M",
    },
    "firefox-smoke": { 1: "U", 2: "U" },
    "webkit-smoke": { 1: "U", 2: "U" },
    ui: "U",
    "ui-journeys": "U",
    "sbom-provenance": "T",
  },
  "ci-simple": {
    "secret-scan": "A",
    quality: {
      core: "Q",
      "lint-1": "Q",
      "lint-2": "Q",
      duplication: "Q",
      rules: "Q",
      advice: "Q",
      records: "Q",
    },
    coverage: {
      "packages-1": "P",
      "packages-2": "P",
      "packages-3": "P",
      "packages-4": "P",
      "packages-5": "P",
      "packages-6": "P",
      "packages-7": "P",
      "packages-8": "P",
      "packages-9": "P",
      "packages-10": "P",
      "packages-11": "P",
      "packages-12": "P",
      "packages-13": "P",
      "packages-14": "P",
      "scripts-1": "S",
      "scripts-2": "S",
      "scripts-3": "S",
      "ui-1": "U",
      "ui-2": "U",
    },
    "coverage-sonar": "C",
    mac: {
      "mac-arm64-smoke": "M",
      "mac-arm64-secure-read": "M",
    },
    "portable-secure-read": {
      "linux-x64": "W",
      "windows-x64": "W",
    },
    "cross-platform-smoke": {
      full: "W",
      install: "W",
      "install-optional": "W",
    },
    browsers: {
      "firefox-1": "U",
      "firefox-2": "U",
      "webkit-1": "U",
      "webkit-2": "U",
      "chromium-1": "U",
    },
    "build-scan-sbom-smoke": "B",
    ui: "U",
    "sbom-provenance": "T",
    ci: "A",
  },
  "code-task-real-binary": { "milestone-1-real-binary": "N" },
  codeql: { Analyze: { actions: "H", "javascript-typescript": "H" } },
  "coding-runtime-publish": { verify: "T", publish: "T" },
  "coding-workbench-customer-shape": {
    "pr-status": "A",
    "published-install": { "windows-2025": "T", "macos-15-intel": "T" },
    qualify: "M",
    "repository-relay": "M",
    "published-registry": "T",
    "published-mac-runtime": { "macos-arm64": "M", "macos-x64": "M" },
    "qualify-npm-runtime": { "macos-arm64": "T", "macos-x64": "T", "windows-x64": "T" },
  },
  "dependency-review": { "dependency-review": "H" },
  "e2e-extended": {
    "extended-e2e": {
      "editor-baseline-1377": "N",
      "editor-layout-1375": "N",
      "editor-manual-pins": "N",
      "coding-workbench-2253": "N",
      "coding-issue-intake": "N",
      "coding-issue-commit": "N",
      "coding-issue-publish": "N",
      "coding-issue-ci": "N",
      "coding-issue-handoff": "N",
      "git-change-chat": "N",
      "formatting-1380": "N",
      "language-intelligence-1383": "N",
      "git-changes-1575": "N",
      "git-status-1386": "N",
      "git-branch-sync-1576": "N",
      "git-client-closeout-1578": "N",
      "git-delivery-475": "N",
      "git-pr-merge-1577": "N",
      "git-publish-476": "N",
      "merge-governance-478": "N",
      "pr-command-center-477": "N",
      "local-knowledge": "N",
      "workspace-trust-2523": "N",
      "multi-root-editor-2525": "N",
      "multi-root-search-2526": "N",
      "per-root-settings-2527": "N",
      "editor-profiles-2528": "N",
      "profile-portability-2529": "N",
      "file-history-2531": "N",
      "workspace-surfaces": "N",
      "operations-surfaces": "N",
      "assistive-surfaces": "N",
      "memoriaviva-m1": "N",
    },
    "code-task-e2e": "N",
    "code-task-real-binary": "N",
  },
  "gateway-negative-control": { "gateway-negative-control": "N" },
  "infra-failure-retry": { observe: "N", "portable-measurements": "N" },
  "installed-gateway-cases": { "installed-gateway-cases": "N" },
  "macos-native-boundary": { "nightly-need": "N", "native-boundary": "M" },
  "main-promotion": { "only-dev-may-merge-to-main": "A" },
  "mutation-security": {
    mutation: {
      "gateway-1": "N",
      "gateway-2": "N",
      "stores-1": "N",
      "stores-2": "N",
      "stores-3": "N",
      authority: "N",
      "debug-launch-1": "N",
      "debug-launch-2": "N",
      "debug-launch-3": "N",
      "debug-launch-4": "N",
      "debug-launch-5": "N",
    },
    "mutation-quality-gate": "N",
  },
  "nightly-perf-evidence": { "detect-drift": "N" },
  "nightly-test-control": { "full-control": "N" },
  "npm-folder-publish": { prepare: "T", qualify: "T", "reserve-tag": "T", publish: "T" },
  "npm-folder-qualify": {
    resolve: "B",
    qualify: { "macos-arm64": "M", "macos-x64": "M", "windows-x64": "B" },
    "standard-account-forms": "M",
  },
  "npm-qualification": {
    "release-files": "T",
    "release-inputs": "T",
    "stage-npm-root": "T",
    "qualify-npm-runtime": "T",
  },
  "opencode-release-watch": { classify: "N", report: "N", publish: "N" },
  "opencode-runtime-qualification": {
    qualify: { "macos-arm64": "T", "macos-x64": "T", "windows-x64": "T" },
    attest: "T",
  },
  "osv-scanner": { scan: "N", "action-advisories": "N" },
  "portable-assets": {
    "input-plan": "A",
    "rehearsal-readiness": "T",
    "release-files": "B",
    "attest-release-files": "T",
    stage: { "windows-x64": "T", "macos-arm64": "M", "macos-x64": "M" },
    "secure-read-harness": { "windows-x64": "W" },
    "release-inputs": "T",
    assemble: "T",
    "stage-npm-root": "B",
    "attest-npm-root": "B",
    "release-packages": "B",
  },
  "process-control": { measure: "N", permit: "N" },
  "promote-latest": { promote: "T" },
  "release-advance": { advance: "T" },
  "release-alignment": { "mac-audit": "N", "confirm-draft": "T", alignment: "T" },
  "release-candidate": { plan: "T", tag: "T" },
  release: {
    request: "T",
    authorize: "T",
    "mac-admission": "T",
    "qualify-customer-shape": "M",
    "native-boundary": "M",
    publish: "T",
  },
  "secret-scanning-queue": { "triage-queue": "N" },
  "sonar-dev-analysis": { coverage: "N", analyze: "N" },
  "test-stability": {
    unit: { 1: "N", 2: "N", 3: "N", 4: "N", 5: "N", 6: "N", 7: "N", 8: "N" },
    smoke: "N",
  },
  "windows-gateway-confinement": { "filter-lifecycle": "W", "relay-confinement": "W" },
  "windows-governed-checks": { "input-plan": "A", "nightly-need": "N", "governed-checks": "W" },
  "windows-native-toolchain": { "input-plan": "A", verify: "W" },
  "windows-step-node": { build: "W", verify: "W" },
  "workbench-journeys": { "input-plan": "A", publish: "U", review: "U", "code-task": "U" },
  "workflow-hygiene": { "workflow-hygiene": "H" },
};

export const jobGroups = Object.fromEntries(
  Object.entries(workflows).flatMap(([flow, jobs]) =>
    Object.entries(jobs).map(([job, group]) => [`${flow}/${job}`, group]),
  ),
);

const NON_PRODUCT = new Set(["Tests only", "Documents only", "Check scripts", "Workflow files"]);

export function isolatedPlan(kind) {
  return NON_PRODUCT.has(kind);
}

function decision(kind, group) {
  // Independent contexts keep their event and path predicates.
  if (kind === "Version cut" && group === "W") return "out";
  if (group === "S" && ["Documents only", "Tests only"].includes(kind)) return "out";
  const column = { H: "A", I: "W" }[group] ?? group;
  const index = columns.indexOf(column);
  const cell = decisions[kind]?.[index] ?? "Run";
  if (cell.startsWith("Out ")) return "out";
  if (cell.startsWith("Reuse ")) return "reuse";
  return "run";
}

export function groupFor(key, leg = "") {
  const declaration = jobGroups[key];
  if (typeof declaration === "string") return leg === "" ? declaration : undefined;
  if (!declaration || !Object.hasOwn(declaration, leg)) return undefined;
  return declaration[leg];
}

export function planFor(kind, key, leg = "") {
  return decision(kind, groupFor(key, leg));
}

export function renderDecisions() {
  const rows = [labels];
  for (const [kind, cells] of Object.entries(decisions)) rows.push([kind, ...cells]);
  const widths = [];
  for (const column of labels.keys()) {
    widths.push(Math.max(3, ...rows.map((row) => row[column].length)));
  }
  const lines = rows.map((row) => row.map((cell, index) => cell.padEnd(widths[index])));
  lines.splice(
    1,
    0,
    widths.map((width) => "-".repeat(width)),
  );
  return lines.map((row) => `| ${row.join(" | ")} |`).join("\n");
}
