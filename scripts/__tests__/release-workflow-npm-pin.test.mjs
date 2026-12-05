import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  EXPECTED_EXACT_TOOLCHAINS,
  EXPECTED_NODE_BASELINE,
  EXPECTED_NPM_ENGINE,
  EXPECTED_PACKAGE_MANAGER,
} from "../check-runtime-toolchain.mjs";

const GITHUB_DIR = resolve(import.meta.dirname, "..", "..", ".github");
const WORKFLOWS_DIR = resolve(GITHUB_DIR, "workflows");
const ACTIONS_DIR = resolve(GITHUB_DIR, "actions");
const EXACT_TOOLCHAIN_CHECK = "node scripts/check-runtime-toolchain.mjs --exact";
// npm trusted publishing needs this CLI version or newer (ADR-0130).
const OIDC_MINIMUM_NPM = [11, 5, 1];
// The tools that can fetch a package, and the verbs with which they do.
const PACKAGE_TOOLS = new Set(["npm", "npx", "yarn", "pnpm", "pnpx", "bun", "bunx", "corepack"]);
const FETCHING_TOOLS = new Set(["npx", "pnpx", "bunx", "corepack"]);
const FETCHING_VERBS = new Set([
  "install",
  "i",
  "add",
  "update",
  "upgrade",
  "exec",
  "x",
  "dlx",
  "global",
]);
const NPM_INSTALL_SCRIPT = /npmjs\.(?:com|org)\/install\.sh/u;
// An npm release archive, by its registry path or its file name (`npm-11.20.0.tgz`, `npm-$V.tgz`,
// `npm-*.tgz`). A package whose name merely starts with `npm-` (`npm-run-all-4.1.5.tgz`) is not one.
const NPM_TARBALL = /\/npm\/-\/npm-|(?:^|[\s/"'=])npm-(?:\d|\$|\*|\{|latest)[^\s/]*\.tgz/u;
// The actions a job with publish authority may use, each pinned to a full commit SHA. A local
// composite action is allowed because its `run:` steps are read by the composite scan below and
// the actions it uses in turn are held to this same list (`refusedReachableActions`).
const PUBLISH_JOB_ACTIONS = new Set([
  "actions/checkout",
  "actions/setup-node",
  "actions/download-artifact",
  "actions/upload-artifact",
  "actions/attest",
]);
const PINNED_ACTION = /^(?<name>[^@\s]+)@[0-9a-f]{40}$/u;
const LOCAL_ACTION = /^\.\/\.github\/actions\/[\w-]+$/u;
const LOCAL_WORKFLOW = /^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/u;

/** The shell commands of a `run:` block: continuations joined, split at command separators. */
function shellCommands(run) {
  return run
    .replaceAll(/\\\r?\n/gu, " ")
    .split(/\r?\n|;|&&|\|\||\|/u)
    .map((command) => command.trim())
    .filter((command) => command.length > 0);
}

/**
 * The words of a command as the shell passes them on: quotes and backslashes are removed wherever
 * they stand in a word, because the shell joins quoted and unquoted parts (`'npm'@11` is `npm@11`).
 */
function words(command) {
  return command.split(/\s+/u).map((word) => word.replaceAll(/["'\\]/gu, ""));
}

function namesNpmPackage(word) {
  return word === "npm" || word.startsWith("npm@");
}

/**
 * True when a shell command makes a registry-served npm available to the job: any package tool that
 * fetches the `npm` package (global or not, pinned or not), the npm install script, or an npm release
 * archive fetched or unpacked by any tool. The publishing npm is the one the verified Node archive
 * bundles, so no spelling of this is acceptable.
 *
 * This reads one command line at a time and cannot see indirection: a script the job runs
 * (`bash scripts/x.sh`), a program that spawns npm (`node -e ...`), a package spec held in a
 * variable (`npm i -g "$NPM_SPEC"`), or what an action referenced by `uses:` does. The action
 * allow-list below bounds the last of these; the others are left to review of the workflow diff.
 */
function replacesNpm(command) {
  if (NPM_INSTALL_SCRIPT.test(command) || NPM_TARBALL.test(command)) return true;
  const all = words(command);
  const toolIndex = all.findIndex((word) => PACKAGE_TOOLS.has(word));
  if (toolIndex === -1) return false;
  const rest = all.slice(toolIndex + 1);
  if (!rest.some(namesNpmPackage)) return false;
  return FETCHING_TOOLS.has(all[toolIndex]) || rest.some((word) => FETCHING_VERBS.has(word));
}

function workflows() {
  return readdirSync(WORKFLOWS_DIR)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map((name) => ({ name, document: parse(readFileSync(resolve(WORKFLOWS_DIR, name), "utf8")) }));
}

function compositeActions() {
  return readdirSync(ACTIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) =>
      ["action.yml", "action.yaml"]
        .map((file) => resolve(ACTIONS_DIR, entry.name, file))
        .filter((path) => existsSync(path))
        .map((path) => ({ name: entry.name, document: parse(readFileSync(path, "utf8")) })),
    );
}

function grantsIdToken(permissions) {
  return permissions === "write-all" || permissions?.["id-token"] === "write";
}

/**
 * A job can mint an OIDC token when its effective permissions grant `id-token: write`: its own
 * block, else the workflow's. A reusable workflow that declares neither inherits the caller's
 * grant, so it counts as holding the authority.
 */
function holdsPublishAuthority(job, document) {
  const effective = job?.permissions ?? document.permissions;
  if (effective !== undefined) return grantsIdToken(effective);
  const triggers = document.on ?? document[true];
  return typeof triggers === "object" && triggers !== null && "workflow_call" in triggers;
}

/** Why a `uses:` reference is not allowed in a job with publish authority, or null when it is. */
function refusedAction(reference) {
  if (LOCAL_ACTION.test(reference)) return null;
  const name = PINNED_ACTION.exec(reference)?.groups?.name;
  if (name === undefined) return "not pinned to a full commit SHA";
  return PUBLISH_JOB_ACTIONS.has(name) ? null : "not an action such a job may use";
}

/** The parsed `action.yml` of a local composite action, or undefined when there is none. */
function localComposite(reference) {
  const directory = resolve(GITHUB_DIR, "..", reference);
  const path = ["action.yml", "action.yaml"]
    .map((file) => resolve(directory, file))
    .find((candidate) => existsSync(candidate));
  return path === undefined ? undefined : parse(readFileSync(path, "utf8"));
}

/**
 * The steps of a local action when it is a composite with steps to read, else why it is refused.
 * Only a composite is admitted: its steps are what this test reads. A JavaScript or Docker action
 * runs code no step names, so the exception for local actions does not cover it.
 */
function compositeSteps(action) {
  if (action === undefined) return "local action not found";
  if (action?.runs?.using !== "composite") return "local action is not a composite";
  const steps = action.runs.steps;
  return Array.isArray(steps) && steps.length > 0 ? steps : "local composite has no steps";
}

/**
 * Every `uses:` reference a list of steps reaches that such a job may not use, as
 * `[reference, reason]`: the steps' own references and, through each local composite action, the
 * references of that action's steps, to any depth. A composite runs with the authority of the job
 * that calls it, so the boundary of a local action is no boundary for the allow-list.
 */
function refusedReachableActions(steps, loadComposite = localComposite, seen = new Set()) {
  return (steps ?? []).flatMap((step) => {
    const reference = step.uses;
    if (reference === undefined || seen.has(reference)) return [];
    seen.add(reference);
    const reason = refusedAction(reference);
    if (reason !== null) return [[reference, reason]];
    if (!LOCAL_ACTION.test(reference)) return [];
    const steps = compositeSteps(loadComposite(reference));
    if (typeof steps === "string") return [[reference, steps]];
    return refusedReachableActions(steps, loadComposite, seen);
  });
}

const NPM_COMMAND = /(?:^|[\s;&|])(?:npm|npx)\s/u;

/**
 * True when a step runs the exact toolchain check so that its failure stops the job: the check is
 * the step's whole command, the step has no condition, and its failure is not tolerated. A check
 * that is a comment, one command among others, conditional or `continue-on-error` does not count.
 */
function enforcesExactToolchain(step) {
  return (
    typeof step.run === "string" &&
    step.run.trim() === EXACT_TOOLCHAIN_CHECK &&
    step.if === undefined &&
    (step["continue-on-error"] ?? false) === false
  );
}

/** Why the steps run npm without an enforced exact toolchain check before it, or null. */
function toolchainGap(steps) {
  const firstNpm = steps.findIndex(
    (step) => typeof step.run === "string" && NPM_COMMAND.test(step.run),
  );
  if (firstNpm === -1) return null;
  const check = steps.findIndex(enforcesExactToolchain);
  if (check === -1) return "runs npm without an enforced exact toolchain check";
  return check < firstNpm ? null : "runs npm before the exact toolchain check";
}

function runLines(job) {
  return (job.steps ?? []).map((step) => (typeof step.run === "string" ? step.run : ""));
}

/** Every job that can mint an OIDC token, as `[label, job]`. */
function publishAuthorityJobs() {
  return workflows().flatMap(({ name, document }) =>
    Object.entries(document.jobs ?? {})
      .filter(([, job]) => holdsPublishAuthority(job, document))
      .map(([id, job]) => [`${name}#${id}`, job]),
  );
}

function versionAtLeast(version, minimum) {
  const parts = version.split(".").map(Number);
  for (const [index, floor] of minimum.entries()) {
    if (parts[index] !== floor) return parts[index] > floor;
  }
  return true;
}

function composite(steps) {
  return { runs: { using: "composite", steps } };
}

// Local actions the publish exception does not cover: their code is not in steps this test reads.
const LOCAL_ACTION_FIXTURES = {
  "./.github/actions/javascript": { runs: { using: "node20", main: "index.js" } },
  "./.github/actions/docker": { runs: { using: "docker", image: "Dockerfile" } },
  "./.github/actions/empty": composite([]),
  "./.github/actions/no-steps": { runs: { using: "composite" } },
  "./.github/actions/no-runs": { name: "nothing" },
};

describe("release workflow npm pin", () => {
  it("finds the jobs that hold publish authority", () => {
    const labels = publishAuthorityJobs().map(([label]) => label);
    expect(labels).toContain("release.yml#publish");
    expect(labels).toContain("coding-runtime-publish.yml#publish");
  });

  it("never replaces npm in a job that holds publish authority", () => {
    // The 0.3.1 publish died on a drifted hand pin of a reinstalled npm; the reinstall itself was
    // the larger defect: it ran registry-served bytes that no repository-owned digest covered with
    // the OIDC and signing authority of the job. The publishing npm is the one the verified Node
    // archive bundles.
    for (const [label, job] of publishAuthorityJobs()) {
      for (const command of runLines(job).flatMap(shellCommands)) {
        expect(replacesNpm(command), `${label}: ${command}`).toBe(false);
      }
    }
  });

  it("never replaces npm in a composite action, which any such job could call", () => {
    for (const { name, document } of compositeActions()) {
      for (const command of runLines(document.runs ?? {}).flatMap(shellCommands)) {
        expect(replacesNpm(command), `${name}: ${command}`).toBe(false);
      }
    }
  });

  it("lets a job with publish authority use only the known actions, each pinned", () => {
    for (const [label, job] of publishAuthorityJobs()) {
      // A called workflow runs with the job's authority; only a local one is read by this test.
      if (job.uses !== undefined) expect(job.uses, label).toMatch(LOCAL_WORKFLOW);
      expect(refusedReachableActions(job.steps), label).toEqual([]);
    }
  });

  it("holds the actions inside a local composite action to the same list", () => {
    const sha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
    const composites = {
      "./.github/actions/outer": composite([
        { uses: "./.github/actions/inner" },
        { run: "echo ok" },
      ]),
      "./.github/actions/inner": composite([
        { uses: `someone/setup-npm@${sha}` },
        { uses: "actions/checkout@v4" },
      ]),
      "./.github/actions/clean": composite([{ uses: `actions/checkout@${sha}` }]),
      "./.github/actions/loop": composite([{ uses: "./.github/actions/loop" }]),
    };
    const load = (reference) => composites[reference];
    expect(refusedReachableActions([{ uses: "./.github/actions/outer" }], load)).toEqual([
      [`someone/setup-npm@${sha}`, "not an action such a job may use"],
      ["actions/checkout@v4", "not pinned to a full commit SHA"],
    ]);
    expect(refusedReachableActions([{ uses: "./.github/actions/clean" }], load)).toEqual([]);
    expect(refusedReachableActions([{ uses: "./.github/actions/loop" }], load)).toEqual([]);
    expect(refusedReachableActions([{ uses: "./.github/actions/missing" }], load)).toEqual([
      ["./.github/actions/missing", "local action not found"],
    ]);
  });

  it.each([
    ["javascript", "local action is not a composite"],
    ["docker", "local action is not a composite"],
    ["no-runs", "local action is not a composite"],
    ["empty", "local composite has no steps"],
    ["no-steps", "local composite has no steps"],
  ])("refuses the local action `%s`: only a composite with steps is read", (name, reason) => {
    const reference = `./.github/actions/${name}`;
    const load = (wanted) => LOCAL_ACTION_FIXTURES[wanted];
    expect(refusedReachableActions([{ uses: reference }], load)).toEqual([[reference, reason]]);
  });

  it("admits every local action of this repository as a composite with steps", () => {
    for (const { name, document } of compositeActions()) {
      expect(Array.isArray(compositeSteps(document)), name).toBe(true);
    }
  });

  it("refuses an unknown, unpinned or remote action for such a job", () => {
    const sha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
    expect(refusedAction(`actions/checkout@${sha}`)).toBeNull();
    expect(refusedAction("./.github/actions/setup-sandbox-isolation")).toBeNull();
    expect(refusedAction("actions/checkout@v4")).toBe("not pinned to a full commit SHA");
    expect(refusedAction(`actions/checkout@${sha.slice(0, 12)}`)).toBe(
      "not pinned to a full commit SHA",
    );
    expect(refusedAction(`someone/setup-npm@${sha}`)).toBe("not an action such a job may use");
    expect(refusedAction("../elsewhere/action")).toBe("not pinned to a full commit SHA");
  });

  it("counts inherited and blanket grants as publish authority", () => {
    const own = { permissions: { "id-token": "write" } };
    const none = { permissions: { contents: "read" } };
    expect(holdsPublishAuthority(own, { permissions: {} })).toBe(true);
    expect(holdsPublishAuthority({}, { permissions: { "id-token": "write" } })).toBe(true);
    expect(holdsPublishAuthority({}, { permissions: "write-all" })).toBe(true);
    expect(holdsPublishAuthority({ permissions: "write-all" }, { permissions: {} })).toBe(true);
    expect(holdsPublishAuthority({}, { on: { workflow_call: {} } })).toBe(true);
    expect(holdsPublishAuthority(none, { permissions: "write-all" })).toBe(false);
    expect(holdsPublishAuthority({}, { permissions: {} })).toBe(false);
    expect(holdsPublishAuthority({}, { on: { push: {} } })).toBe(false);
  });

  it("verifies the exact governed toolchain before the first npm command of such a job", () => {
    for (const [label, job] of publishAuthorityJobs()) {
      expect(toolchainGap(job.steps ?? []), label).toBeNull();
    }
  });

  it("counts only a toolchain check that runs and whose failure stops the job", () => {
    const npm = { run: "npm ci --ignore-scripts" };
    const check = { run: EXACT_TOOLCHAIN_CHECK };
    const missing = "runs npm without an enforced exact toolchain check";
    expect(toolchainGap([{ uses: "actions/checkout" }, check, npm])).toBeNull();
    expect(toolchainGap([{ run: `${EXACT_TOOLCHAIN_CHECK}\n` }, npm])).toBeNull();
    expect(toolchainGap([check, { run: "echo no package manager here" }])).toBeNull();
    expect(toolchainGap([npm, check])).toBe("runs npm before the exact toolchain check");
    for (const weakened of [
      { run: `# ${EXACT_TOOLCHAIN_CHECK}` },
      { run: `echo "${EXACT_TOOLCHAIN_CHECK}"` },
      { run: `${EXACT_TOOLCHAIN_CHECK} || true` },
      { run: `set +e\n${EXACT_TOOLCHAIN_CHECK}\necho done` },
      { ...check, if: false },
      { ...check, if: "github.event_name == 'push'" },
      { ...check, "continue-on-error": true },
      { ...check, "continue-on-error": "${{ inputs.lenient }}" },
      { name: EXACT_TOOLCHAIN_CHECK },
    ]) {
      expect(toolchainGap([weakened, npm]), JSON.stringify(weakened)).toBe(missing);
    }
  });

  it("recognises every spelling that would replace npm, and leaves ordinary npm commands alone", () => {
    for (const replaced of [
      "npm install --global --ignore-scripts npm@11.20.0",
      "npm install -g npm@latest",
      "npm i -g npm",
      "npm install npm@11.20.0 --global",
      "npm update -g npm",
      "npm --global install npm@11.20.0",
      "npm install --location=global npm@11.20.0",
      "npm i --location global npm@latest",
      "npm install --global \\\n  --ignore-scripts npm@11.20.0",
      'npm install --prefix "$RUNNER_TEMP/npm" npm@11',
      "npm exec --yes npm@11.20.0 -- publish",
      "npm x npm@11.20.0 publish",
      "npx --yes npm@11.20.0 publish",
      "npx npm publish",
      "corepack prepare npm@11.20.0 --activate",
      "yarn global add npm@11.20.0",
      "pnpm add -g npm@11.20.0",
      "pnpm dlx npm@11.20.0 publish",
      "bunx npm@11.20.0 publish",
      "curl -fsSL https://www.npmjs.com/install.sh | sh",
      'curl -fsSL https://registry.npmjs.org/npm/-/npm-11.20.0.tgz | tar -xz -C "$RUNNER_TEMP"',
      "wget -q https://registry.npmjs.org/npm/-/npm-11.20.0.tgz",
      'wget "$REGISTRY/npm/-/npm-$NPM_VERSION.tgz"',
      "tar -xzf npm-11.20.0.tgz",
      "tar -xzf downloads/npm-*.tgz",
      "npm install --global ./npm-11.20.0.tgz",
      "node --version && sudo npm install -g npm",
      // Quoted text is treated as a command on purpose: `sh -c "..."` runs it.
      'sh -c "npm install -g npm"',
      // The shell joins quoted and unquoted parts of one word.
      "npm install --global 'npm'@11.20.0",
      'npm install -g "npm"@latest',
      "npm install -g n'p'm",
      'npm i -g np"m@"11.20.0',
      "npm install -g np\\m@11.20.0",
      "npx 'npm' publish",
    ]) {
      expect(shellCommands(replaced).some(replacesNpm), replaced).toBe(true);
    }
    for (const ordinary of [
      "npm ci --ignore-scripts",
      "npm run build:packages",
      "npm publish --provenance",
      "npm install --global --ignore-scripts @oscharko-dev/keiko@1.0.0",
      "npm install --no-save npm-run-all@4.1.5",
      "npm install --no-save 'npm-run-all'@4.1.5",
      "tar -xzf npm-run-all-4.1.5.tgz",
      "tar -xzf keiko-npm-folder.tgz",
      "npm pack --pack-destination dist",
      "npm view npm version",
      "node scripts/check-runtime-toolchain.mjs --exact",
    ]) {
      expect(shellCommands(ordinary).some(replacesNpm), ordinary).toBe(false);
    }
  });

  it("governs one npm: the bundled one of the Node baseline, new enough for trusted publishing", () => {
    expect(EXPECTED_PACKAGE_MANAGER).toBe(`npm@${EXPECTED_NPM_ENGINE}`);
    expect(EXPECTED_EXACT_TOOLCHAINS).toEqual([
      { node: EXPECTED_NODE_BASELINE, npm: EXPECTED_NPM_ENGINE },
    ]);
    expect(versionAtLeast(EXPECTED_NPM_ENGINE, OIDC_MINIMUM_NPM)).toBe(true);
  });
});
