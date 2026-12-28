// The job classification and the actions form one decision table. The workflow
// still owns event eligibility, runner labels and its executable matrix.
const columns = "A Q S P U C B W M T N".split(" ");
const labels = ["Change", "Admission", "Quality", "Scripts", "Packages", "UI", "Coverage", "Build", "Windows", "Mac", "Release", "Control"];

export const decisions = {
  "Tests only": ["Run diff", "Run lint", "Run affected", "Run changed only", "Run changed only", "Run test gate", "Out same build", "Run native tests", "Run locally", "Out no tag", "Out daytime"],
  "Documents only": ["Run diff", "Run text", "Run links", "Out prose", "Out prose", "Out prose", "Out prose", "Out prose", "Out prose", "Out prose", "Out daytime"],
  "Check scripts": ["Run diff", "Run lint", "Run contracts", "Out tooling", "Out tooling", "Run script gate", "Out same build", "Run governed tools", "Run local tools", "Out no tag", "Out daytime"],
  "Workflow files": ["Run diff", "Run wiring", "Run contracts", "Out plumbing", "Out plumbing", "Run script gate", "Out plumbing", "Run native wiring", "Run local wiring", "Out no tag", "Out daytime"],
  "One product package": ["Run diff", "Run source", "Run contracts", "Run consumers", "Run if reached", "Run changed lines", "Run smoke", "Run native", "Run local", "Out no tag", "Out daytime"],
  "Shared package": ["Run diff", "Run source", "Run contracts", "Run closure", "Run consumers", "Run changed lines", "Run smoke", "Run native", "Run local", "Out no tag", "Out daytime"],
  "User interface": ["Run diff", "Run source", "Run contracts", "Run consumers", "Run engines", "Run changed lines", "Run bundle", "Run native", "Run local", "Out no tag", "Out daytime"],
  "Dependency": ["Run lock", "Run graph", "Run contracts", "Run resolution", "Run bundle", "Run changed lines", "Run install", "Run install", "Run local", "Out no tag", "Out daytime"],
  "Coding runtime": ["Run pins", "Run admission", "Run contracts", "Run runtime", "Run journeys", "Run changed lines", "Run stage", "Run native", "Run local", "Run before ship", "Out daytime"],
  "Version cut": ["Run diff", "Run release text", "Out proven base", "Out proven base", "Out proven base", "Out version data", "Run package", "Run I only", "Out until night", "Out until tag", "Out daytime"],
  "PR correction": ["Run diff", "Run range", "Run changed tests", "Reuse equal inputs", "Reuse equal inputs", "Run merge", "Reuse equal inputs", "Reuse equal inputs", "Run local", "Out no tag", "Out daytime"],
  "Merge to dev": ["Run identity", "Reuse tree", "Reuse tree", "Reuse tree", "Reuse tree", "Reuse blobs", "Reuse tree", "Reuse tree", "Out until night", "Run plan", "Out daytime"],
  "Tag": ["Run identity", "Reuse tree", "Reuse tree", "Reuse tree", "Reuse tree", "Reuse tree", "Reuse digests", "Run receipts", "Run receipts", "Run attest", "Out daytime"],
  "Release": ["Run owner", "Reuse tree", "Reuse tree", "Reuse tree", "Reuse tree", "Reuse tree", "Reuse assets", "Reuse receipts", "Reuse receipts", "Run publish", "Out daytime"],
  "Night": ["Run freshness", "Run full", "Run full", "Run full", "Run full", "Run analysis", "Run smoke", "Run control", "Run hosted", "Run alignment", "Run drift"],
};

const workflows = {
  "ci-health": {"report": "N"},
  "ci": {"protected-branch-gate": "A", "change-scope": "A", "verified-tree": "A", "semantic-duplication": "Q", "secret-scan": "A", "core-quality": "Q", "repository-lint": {"1": "Q", "2": "Q"}, "sonar-early": "Q", "sonar-rules-engine": "Q", "mac-coverage": "M", "coverage-first": "A", "coverage-packages": {"1": "P", "2": "P", "3": "P", "4": "P", "5": "P", "6": "P"}, "coverage-ui": "U", "coverage-scripts": {"1": "S", "2": "S", "3": "S"}, "coverage-sonar": "C", "mac-smoke-proof": "M", "mac-proof": "M", "portable-secure-read": {"linux-x64": "W", "windows-x64": "W", "macos-arm64": "M", "macos-x64": "M"}, "hotfix-lane": "A", "ci": "A", "build-scan-sbom-smoke": "B", "cross-platform-smoke": {"windows-latest-full": "W", "windows-latest-install": "I", "windows-latest-install-optional": "W", "macos-latest-full": "M"}, "firefox-smoke": {"1": "U", "2": "U"}, "webkit-smoke": {"1": "U", "2": "U"}, "ui": "U", "ui-journeys": "U", "sbom-provenance": "T"},
  "code-task-real-binary": {"milestone-1-real-binary": "N"},
  "codeql": {"Analyze": {"actions": "H", "javascript-typescript": "H"}},
  "coding-runtime-publish": {"verify": "T", "publish": "T"},
  "coding-workbench-customer-shape": {"published-install": {"windows-2025": "T", "macos-15-intel": "T"}, "qualify": "M", "repository-relay": "M", "qualify-npm-runtime": {"macos-arm64": "T", "macos-x64": "T", "windows-x64": "T"}},
  "dependency-review": {"dependency-review": "H"},
  "e2e-extended": {"extended-e2e": {"editor-baseline-1377": "N", "editor-layout-1375": "N", "editor-manual-pins": "N", "coding-workbench-2253": "N", "coding-issue-intake": "N", "coding-issue-commit": "N", "coding-issue-publish": "N", "coding-issue-ci": "N", "coding-issue-handoff": "N", "git-change-chat": "N", "formatting-1380": "N", "language-intelligence-1383": "N", "git-changes-1575": "N", "git-status-1386": "N", "git-branch-sync-1576": "N", "git-client-closeout-1578": "N", "git-delivery-475": "N", "git-pr-merge-1577": "N", "git-publish-476": "N", "merge-governance-478": "N", "pr-command-center-477": "N", "local-knowledge": "N", "workspace-trust-2523": "N", "multi-root-editor-2525": "N", "multi-root-search-2526": "N", "per-root-settings-2527": "N", "editor-profiles-2528": "N", "profile-portability-2529": "N", "file-history-2531": "N", "workspace-surfaces": "N", "operations-surfaces": "N", "assistive-surfaces": "N", "memoriaviva-m1": "N"}, "code-task-e2e": "N", "code-task-real-binary": "N"},
  "infra-failure-retry": {"observe": "N"},
  "macos-native-boundary": {"nightly-need": "N", "required-mac-jobs": "M", "native-boundary": "M"},
  "main-promotion": {"only-dev-may-merge-to-main": "A"},
  "mutation-security": {"mutation": {"gateway-1": "N", "gateway-2": "N", "stores-1": "N", "stores-2": "N", "authority": "N", "debug-launch-1": "N", "debug-launch-2": "N", "debug-launch-3": "N"}, "mutation-quality-gate": "N"},
  "nightly-perf-evidence": {"detect-drift": "N"},
  "nightly-test-control": {"full-control": "N"},
  "npm-folder-publish": {"prepare": "T", "qualify": "T", "reserve-tag": "T", "publish": "T"},
  "npm-folder-qualify": {"resolve": "B", "qualify": {"macos-arm64": "M", "macos-x64": "M", "windows-x64": "B"}, "standard-account-forms": "M"},
  "opencode-release-watch": {"classify": "N", "report": "N", "publish": "N"},
  "opencode-runtime-qualification": {"qualify": {"macos-arm64": "T", "macos-x64": "T", "windows-x64": "T"}, "attest": "T"},
  "osv-scanner": {"scan": "N", "action-advisories": "N"},
  "portable-assets": {"rehearsal-readiness": "T", "release-files": "B", "attest-release-files": "T", "stage": {"windows-x64": "B", "macos-arm64": "M", "macos-x64": "M"}, "secure-read-harness": {"windows-x64": "W"}, "release-inputs": "T", "assemble": "T", "stage-npm-root": "B", "qualify-npm-runtime": "T"},
  "process-control": {"measure": "N", "permit": "N"},
  "release-advance": {"advance": "T"},
  "release-alignment": {"alignment": "T"},
  "release-candidate": {"plan": "T", "tag": "T"},
  "release": {"request": "T", "authorize": "T", "qualify-customer-shape": "T", "native-boundary": "T", "publish": "T"},
  "secret-scanning-queue": {"triage-queue": "N"},
  "sonar-dev-analysis": {"coverage": "N", "analyze": "N"},
  "test-stability": {"unit": {"1": "N", "2": "N", "3": "N", "4": "N", "5": "N", "6": "N", "7": "N", "8": "N"}, "smoke": "N"},
  "windows-gateway-confinement": {"filter-lifecycle": "W", "relay-confinement": "W"},
  "windows-governed-checks": {"nightly-need": "N", "governed-checks": "W"},
  "windows-native-toolchain": {"verify": "W"},
  "windows-step-node": {"build": "W", "verify": "W"},
  "workbench-journeys": {"publish": "U", "review": "U", "code-task": "U"},
  "workflow-hygiene": {"workflow-hygiene": "H"},
};

export const jobGroups = Object.fromEntries(
  Object.entries(workflows).flatMap(([flow, jobs]) =>
    Object.entries(jobs).map(([job, group]) => [`${flow}/${job}`, group]),
  ),
);

function decision(kind, group) {
  // Independent contexts keep their own event and path predicates.
  if (group === "I") return decision(kind, "W");
  if (kind === "Version cut" && group === "W") return "out";
  const index = columns.indexOf(group === "H" ? "A" : group);
  const cell = decisions[kind]?.[index];
  if (cell?.startsWith("Out ")) return "out";
  if (cell?.startsWith("Reuse ")) return "reuse";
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
  const lines = rows.map((row) => `| ${row.join(" | ")} |`);
  lines.splice(1, 0, `|${"---|".repeat(labels.length)}`);
  return lines.join("\n");
}
