// The gaps between the local SonarJS scan and the pull request's workflow and CodeQL jobs.
import { existsSync, readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { workflowScanPins } from "./workflow-scan.mjs";

const FOLDER = ".github/workflows";
const LANGUAGES = ["actions", "javascript-typescript"];
// github/codeql-action v4.39.7 src/defaults.json, the default bundle for both init legs.
export const BUNDLE = "2.27.7";

function privileged(events) {
  const triggers = typeof events === "string" ? [events] : events;
  const names = Array.isArray(triggers) ? triggers : Object.keys(triggers ?? {});
  return names.includes("workflow_run") || names.includes("pull_request_target");
}

/** Mirror the checkout shape that githubactions:S7631 reported three times on #5039. */
export function checkoutFindings(source, accepted) {
  const workflow = parse(source);
  if (!privileged(workflow.on)) return [];
  return Object.entries(workflow.jobs).flatMap(([name, job]) =>
    (job.steps ?? [])
      .filter(
        (step) =>
          /^actions\/checkout@/iu.test(step.uses) &&
          Object.hasOwn(step.with ?? {}, "ref") &&
          (accepted === undefined || step.with.ref !== accepted),
      )
      .map(() => name),
  );
}

// The runner looks a program up before it starts it, and throws for a missing one.
function installed(run, program) {
  try {
    return run(program, ["--version"]).status === 0;
  } catch {
    return false;
  }
}

export function actionlint(source, files, run) {
  const version = /\/actionlint\/releases\/download\/v(\d+\.\d+\.\d+)\//u.exec(source)?.[1];
  if (!version || files.length === 0) throw new Error("Missing actionlint pin or workflow inputs.");
  const actual = run("actionlint", ["-version"]);
  if (actual.status !== 0 || actual.stdout.trim().split(/\s/u)[0] !== version) {
    throw new Error(`Install actionlint ${version} as pinned by workflow hygiene.`);
  }
  // actionlint skips its shell rules without a word when shellcheck is missing; GitHub's runner has it.
  if (!installed(run, "shellcheck")) {
    throw new Error("Install shellcheck: without it actionlint skips every finding in a run step.");
  }
  const result = run("actionlint", ["-color", ...files]);
  if (result.status !== 0) throw new Error(result.stdout + result.stderr || "actionlint failed");
  return version;
}

function read(cwd, path) {
  return readFileSync(join(cwd, path), "utf8");
}

function workflowRules(cwd, files) {
  const problems = [];
  // The only reviewed refs covered by the two resource-scoped acceptances in sonar-project.properties.
  const accepted = new Map([
    [`${FOLDER}/release-advance.yml`, "${{ github.sha }}"],
    [`${FOLDER}/infra-failure-retry.yml`, "${{ github.event.repository.default_branch }}"],
  ]);
  for (const file of files) {
    const source = read(cwd, file);
    for (const job of checkoutFindings(source, accepted.get(file))) {
      problems.push(`${file} ${job}: githubactions:S7631 checkout ref on a privileged trigger`);
    }
  }
  if (problems.length) throw new Error(problems.join("\n"));
}

export function workflowChecks(cwd, paths, run) {
  const workflows = readdirSync(join(cwd, FOLDER))
    .filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => `${FOLDER}/${name}`)
    .sort((first, second) => first.localeCompare(second));
  const hygiene = read(cwd, `${FOLDER}/workflow-hygiene.yml`);
  if (!workflowScanPins([hygiene])) throw new Error("Missing zizmor pin in workflow hygiene");
  const version = actionlint(hygiene, workflows, run);
  // Evaluate the whole changed workflow, including inactive jobs and pre-existing trigger lines.
  workflowRules(
    cwd,
    workflows.filter((path) => paths.includes(path)),
  );
  return version;
}

const ACTION_PIN = "536ab0cf61cdc964bbc218ac93b5274e7c297b2c";

function codeqlLanguages(source) {
  const job = parse(source).jobs.Analyze;
  const [checkout, init, analyze] = job.steps;
  const languages = job.strategy.matrix.language;
  const expected = { languages: "${{ matrix.language }}", "build-mode": "none" };
  if (
    !checkout.uses.startsWith("actions/checkout@") ||
    init.uses !== `github/codeql-action/init@${ACTION_PIN}` ||
    analyze.uses !== `github/codeql-action/analyze@${ACTION_PIN}` ||
    job.steps.length !== 3 ||
    JSON.stringify(languages) !== JSON.stringify(LANGUAGES) ||
    JSON.stringify(init.with) !== JSON.stringify(expected) ||
    JSON.stringify(analyze.with) !==
      JSON.stringify({ category: "/language:${{ matrix.language }}" })
  ) {
    throw new Error("CodeQL changed. Compare the bundle, languages and query suite with CI.");
  }
  return languages;
}

export function languagePlan(source, paths) {
  const languages = codeqlLanguages(source);
  if (
    paths.some((file) =>
      /^(?:package(?:-lock)?\.json|\.github\/codeql|\.github\/workflows\/codeql\.yml)/u.test(file),
    )
  ) {
    return languages;
  }
  const actions = paths.some((file) => /^\.github\/(?:workflows|actions)\//u.test(file));
  const javascript = paths.some((file) =>
    /\.(?:[cm]?[jt]sx?|es6|vue|html?|json|svelte|astro)$/iu.test(file),
  );
  return languages.filter((language) => (language === "actions" ? actions : javascript));
}

export function sarifFindings(report) {
  if (!Array.isArray(report.runs) || report.runs.length === 0)
    throw new Error("Missing CodeQL run");
  let total = 0;
  for (const { results, invocations } of report.runs) {
    if (
      !Array.isArray(results) ||
      !Array.isArray(invocations) ||
      !invocations.length ||
      invocations.some((entry) => entry.executionSuccessful !== true)
    ) {
      throw new Error("Incomplete CodeQL analysis");
    }
    total += results.length;
  }
  return total;
}

function analyze(language, root, source, run) {
  const database = join(root, language);
  const output = join(root, `${language}.sarif`);
  const started = Date.now();
  const create = run("codeql", [
    "database",
    "create",
    database,
    "--build-mode=none",
    `--language=${language}`,
    `--source-root=${source}`,
  ]);
  if (create.status !== 0) throw new Error(`CodeQL extraction failed for ${language}`);
  const verdict = run("codeql", [
    "database",
    "analyze",
    database,
    "--format=sarif-latest",
    `--output=${output}`,
    "--threads=2",
  ]);
  if (verdict.status !== 0) throw new Error(`CodeQL analysis failed for ${language}`);
  const count = sarifFindings(JSON.parse(readFileSync(output, "utf8")));
  const ms = Date.now() - started;
  console.log(`CodeQL ${language} default suite: ${ms} ms, ${count} findings`);
  if (count > 0) throw new Error(`CodeQL ${language} reported ${count} findings`);
  return { language, ms };
}

// Every changed file that can hold code CodeQL reads, pages with inline script included.
const SCRIPT = /\.(?:[cm]?[jt]sx?|es6|vue|html?|svelte|astro)$/iu;
const CHANGED_ONLY =
  "CodeQL javascript-typescript read the changed files only: a data flow through an unchanged file is seen on GitHub.";

// The whole JavaScript tree took more than 50 minutes on a four-core machine, so only the changed
// scripts are read. The actions analysis takes seconds and reads everything.
function materialize(cwd, root, language, paths, run) {
  const prefix = join(root, `source-${language}`);
  let selected = ["--all"];
  if (language !== "actions") {
    const files = paths.filter((file) => SCRIPT.test(file) && existsSync(join(cwd, file)));
    if (files.length === 0) return undefined;
    selected = ["--", ...files];
  }
  if (run("git", ["checkout-index", `--prefix=${prefix}/`, ...selected]).status !== 0) {
    throw new Error("Cannot materialize tracked CodeQL sources.");
  }
  return prefix;
}

/** Analyze committed sources, including test fixtures. The CLI exit status alone misses alerts. */
export function codeqlChecks(cwd, paths, run) {
  const languages = languagePlan(read(cwd, `${FOLDER}/codeql.yml`), paths);
  if (languages.length === 0) return [];
  const version = run("codeql", ["version", "--format=json"]);
  if (version.status !== 0 || JSON.parse(version.stdout).version !== BUNDLE) {
    throw new Error(`Install CodeQL bundle ${BUNDLE} with its default query packs.`);
  }
  const root = mkdtempSync(join(tmpdir(), "keiko-codeql-"));
  try {
    return languages.flatMap((language) => {
      const source = materialize(cwd, root, language, paths, run);
      if (source === undefined) return [];
      const result = analyze(language, root, source, run);
      if (language !== "actions") console.log(CHANGED_ONLY);
      return [result];
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
