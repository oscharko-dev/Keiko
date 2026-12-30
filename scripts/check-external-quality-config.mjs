#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { parse as parseYaml } from "yaml";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CODERABBIT_POLICY_DIGEST = "3658e3444f9e43a5817276754ad388a9c9209f603da8371ff51ede57b105786b";
const CODERABBIT_TEXT_CHECKS = [
  ['profile: "assertive"', "CodeRabbit must keep its assertive review profile"],
  [
    "  request_changes_workflow: true",
    "CodeRabbit findings must request changes until their conversations are resolved",
  ],
  ["  commit_status: false", "CodeRabbit must not emit a quota-dependent merge status"],
  ["  fail_commit_status: false", "CodeRabbit failure status must remain advisory"],
  ["  review_status: false", "CodeRabbit review state must remain advisory"],
  ["review_details: true", "CodeRabbit must disclose incomplete or suppressed review scope"],
  ["high_level_summary: false", "CodeRabbit must not mutate the pull-request description"],
  ["auto_incremental_review: true", "CodeRabbit must review pull request updates"],
  ["auto_pause_after_reviewed_commits: 0", "CodeRabbit must not pause after head updates"],
  ["drafts: false", "CodeRabbit draft auto-review must remain disabled"],
  ['base_branches:\n      - "dev"', "CodeRabbit must review every pull request targeting dev"],
  ["ignore_usernames: []", "CodeRabbit must not omit bot-authored pull requests"],
  ["web_search:\n    enabled: false", "CodeRabbit must not add untrusted web context"],
  [
    "allow_non_org_members: false",
    "CodeRabbit commands must remain restricted to organization members",
  ],
  ["automatic_repository_linking: false", "CodeRabbit must not widen review context"],
  [
    "override_requested_reviewers_only: true",
    "CodeRabbit failures must not be overridable by the pull-request author",
  ],
  ['docstrings:\n      mode: "off"', "CodeRabbit must not impose a foreign docstring convention"],
  ['title:\n      mode: "warning"', "CodeRabbit title feedback must remain advisory"],
  ['description:\n      mode: "warning"', "CodeRabbit description feedback must remain advisory"],
  [
    'issue_assessment:\n      mode: "off"',
    "CodeRabbit must leave issue-scope enforcement to deterministic gates",
  ],
  [
    'files: "AGENTS.md,CONTRIBUTING.md,docs/feature-contracts.md,docs/qa/review-standards.md"',
    "CodeRabbit must consume repository governance",
  ],
  [
    'files: "docs/adr/ADR-0019-modular-package-architecture.md,docs/adr/ADR-0129-product-wide-authority-and-autonomy-model.md,docs/adr/ADR-0131-ci-based-sonarcloud-analysis-and-banking-grade-gate.md,docs/adr/ADR-0135-deterministic-dev-delivery-and-keiko-for-quality.md,docs/adr/ADR-0167-zero-cost-autonomous-quality-gates.md,docs/adr/ADR-0168-quota-tolerant-review-settlement.md,docs/adr/ADR-0169-*.md,docs/adr/ADR-0176-retire-keiko-for-quality.md"',
    "CodeRabbit must consume canonical architecture, authority, Sonar, and delivery decisions",
  ],
];

function read(repoRoot, path) {
  return readFileSync(join(repoRoot, path), "utf8");
}

export function loadExternalQualitySources(repoRoot = REPO_ROOT) {
  return {
    ciWorkflow: read(repoRoot, ".github/workflows/ci.yml"),
    hygieneWorkflow: read(repoRoot, ".github/workflows/workflow-hygiene.yml"),
    codeRabbitConfig: read(repoRoot, ".coderabbit.yaml"),
    packageJson: read(repoRoot, "package.json"),
  };
}

function isJsonObject(value) {
  return value !== null && !Array.isArray(value) && typeof value === "object";
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry));
  if (!isJsonObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort((left, right) => (left < right ? -1 : Number(left > right)))
      .map((key) => [key, canonicalize(value[key])]),
  );
}

export function semanticDigest(value) {
  return createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex");
}

function parseYamlObject(source, label) {
  try {
    const value = parseYaml(source, { maxAliasCount: 0 });
    if (!isJsonObject(value)) throw new Error("parsed value is not a YAML object");
    return { problems: [], value };
  } catch {
    return { problems: [`${label} must contain a valid alias-free YAML object`] };
  }
}

function parseJsonObject(source, label) {
  try {
    const value = JSON.parse(source);
    if (!isJsonObject(value)) throw new Error("parsed value is not a JSON object");
    return { problems: [], value };
  } catch {
    return { problems: [`${label} must contain a valid JSON object`] };
  }
}

function missingText(source, expected, finding) {
  return source.includes(expected) ? [] : [finding];
}

function validateCodeRabbitConfig(source) {
  const parsed = parseYamlObject(source, "codeRabbitConfig");
  if (parsed.value === undefined) return parsed.problems;
  const problems = CODERABBIT_TEXT_CHECKS.flatMap(([expected, finding]) =>
    missingText(source, expected, finding),
  );
  if (parsed.value.reviews?.auto_review?.enabled !== true) {
    problems.push("CodeRabbit automatic review must remain enabled");
  }
  for (const feature of [
    "docstrings",
    "unit_tests",
    "simplify",
    "autofix",
    "fix_ci",
    "resolve_merge_conflict",
  ]) {
    const pattern = new RegExp(String.raw`${feature}:\n\s+enabled: false`, "u");
    if (!pattern.test(source)) problems.push(`CodeRabbit ${feature} mutation must remain disabled`);
  }
  if (semanticDigest(parsed.value) !== CODERABBIT_POLICY_DIGEST) {
    problems.push("CodeRabbit semantic review policy must match the reviewed configuration");
  }
  return problems;
}

function validatePackage(packageJson) {
  const parsed = parseJsonObject(packageJson, "packageJson");
  if (parsed.value === undefined) return parsed.problems;
  const duplicationCommand = "node scripts/check-semantic-duplication.mjs";
  const checks = [
    [parsed.value.devDependencies?.fallow, "3.35.0", "fallow must be pinned to 3.35.0"],
    [
      parsed.value.devDependencies?.yaml,
      "2.9.1",
      "yaml must be pinned to 2.9.1 for semantic reviewer-policy validation",
    ],
    [
      parsed.value.scripts?.["check:external-quality-config"],
      "node scripts/check-external-quality-config.mjs",
      "check:external-quality-config script is missing or redirected",
    ],
    [
      parsed.value.scripts?.["check:review-bot-suppression"],
      "node scripts/check-review-bot-suppression.mjs",
      "check:review-bot-suppression script is missing or redirected",
    ],
    [
      parsed.value.scripts?.["check:semantic-duplication"],
      duplicationCommand,
      "semantic duplication must fail on every changed clone group",
    ],
  ];
  return checks.filter(([actual, expected]) => actual !== expected).map(([, , finding]) => finding);
}

// A full-line YAML comment is not executed, so it must not count as a Gitleaks invocation. Counting
// the raw source let a workflow with NO live scan but one commented redacted command reach
// `scans === redactedScans === 1`, which satisfied the zero-scan guard and the redaction guard at
// once while no secret scan ran at all (#3463 review). Only a leading `#` can carry a whole
// commented-out command; a `#` inside a shell string is left alone, so no live command is dropped.
function executableWorkflowSource(source) {
  return source
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
}

// Counted, not merely present: `--redact=100` appearing SOMEWHERE proved every Gitleaks call was
// redacted only while there was exactly one call. The secret scan now runs two (the branch history
// and the squash equivalent), so an unredacted second call would satisfy a contains check while
// leaking in its own output. Every invocation must carry each flag.
function validateSecretScans(executable) {
  const count = (pattern) => executable.match(pattern)?.length ?? 0;
  const scans = count(/\$\{RUNNER_TEMP\}\/gitleaks" git /gu);
  const redacted = count(/\$\{RUNNER_TEMP\}\/gitleaks" git --redact=100 /gu);
  const asText = count(/--log-opts="\$\{GITLEAKS_LOG_OPTS\} /gu);
  const problems = [];
  if (scans === 0 || redacted !== scans) {
    problems.push("Gitleaks output must remain fully redacted");
  }
  // Set once, for the whole job: a second setting on a step would override it unseen.
  const settings = [
    ['GITLEAKS_LOG_OPTS: "--text --no-textconv"', /GITLEAKS_LOG_OPTS:/gu],
    ['GIT_ATTR_SOURCE: "4b825dc642cb6eb9a060e54bf8d69288fbee4904"', /GIT_ATTR_SOURCE:/gu],
  ];
  // Before a job's steps: a step's own environment would leave the other scan without it.
  const jobs = executable.split(/\n(?= {2}[\w-]+:\n)/u);
  const scanJobs = jobs.filter((job) => job.includes('gitleaks" git '));
  const setOnce = settings.every(
    ([line, name]) =>
      count(name) === scanJobs.length &&
      scanJobs.every((job) => job.split("\n    steps:\n")[0].includes(line)),
  );
  if (asText !== scans || !setOnce) {
    problems.push("every Gitleaks scan must read every committed file as text");
  }
  return problems;
}

function missingWorkflowLines(source, checks) {
  const lines = new Set(source.split("\n").map((line) => line.trim()));
  return checks.flatMap(([expected, finding]) => (lines.has(expected) ? [] : [finding]));
}

function validateCiWorkflow(source) {
  const checks = [
    ['GITLEAKS_VERSION: "8.30.1"', "Gitleaks must remain pinned to the reviewed OSS release"],
    [
      'run: npm run check:semantic-duplication -- --changed-since "$QUALITY_BASE_SHA"',
      "required ci must run diff-scoped semantic duplication",
    ],
    ["- secret-scan", "required ci must aggregate the secret scan"],
    ["- semantic-duplication", "required ci must aggregate semantic duplication"],
    [
      "- run: npm run check:external-quality-config",
      "required ci must execute check:external-quality-config",
    ],
  ];
  const problems = missingWorkflowLines(source, checks);
  problems.push(...validateSecretScans(executableWorkflowSource(source)));
  const resolver = 'node scripts/resolve-quality-range.mjs >> "$GITHUB_OUTPUT"';
  const lines = executableWorkflowSource(source)
    .split("\n")
    .filter((line) => line.includes(resolver));
  if (lines.length !== 2 || lines.some((line) => line.trim() !== resolver)) {
    problems.push("quality gates must share exactly two immutable-range resolver calls");
  }
  return problems;
}

// The title and the description are judged once (#4810), by the required `workflow hygiene` context:
// ci.yml does not run for an edit of them (ADR-0178 D6).
function validateHygieneWorkflow(source) {
  const checks = [
    ["- edited", "workflow hygiene must rerun when pull-request metadata changes"],
    [
      "run: node scripts/check-review-bot-suppression.mjs",
      "workflow hygiene must reject pull-request metadata that suppresses CodeRabbit",
    ],
    [
      "run: node scripts/check-pull-request-base.mjs",
      "workflow hygiene must refuse a base branch that CI has not measured",
    ],
  ];
  return missingWorkflowLines(source, checks);
}

export function validateExternalQualitySources(sources) {
  return [
    ...validatePackage(sources.packageJson),
    ...validateCodeRabbitConfig(sources.codeRabbitConfig),
    ...validateCiWorkflow(sources.ciWorkflow),
    ...validateHygieneWorkflow(sources.hygieneWorkflow),
  ];
}

export function main(
  qualitySources = loadExternalQualitySources(),
  log = console.log,
  error = console.error,
) {
  const problems = validateExternalQualitySources(qualitySources);
  if (problems.length > 0) {
    for (const problem of problems) error(`external-quality-config: ${problem}`);
    return 1;
  }
  log("external-quality-config: PASS — CodeRabbit and deterministic repository gates are bound");
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
