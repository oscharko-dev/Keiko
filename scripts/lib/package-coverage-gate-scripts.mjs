// These script paths carry migrated absolute file floors. Script tests own their coverage;
// the consolidated package gate reads these entries from the script report as well.
export const PACKAGE_COVERAGE_GATE_SCRIPTS = Object.freeze([
  "scripts/check-lcov-source-mapping.mjs",
  "scripts/check-mutation-quality.mjs",
  "scripts/check-mutation-scope.mjs",
  "scripts/check-sonar-analysis-log.mjs",
  "scripts/check-sonar-main-quality-gate.mjs",
  "scripts/check-sonar-pr-quality-gate.mjs",
  "scripts/sonar-analysis-scope.mjs",
  "scripts/sonar-quality-gate-contract.mjs",
]);
