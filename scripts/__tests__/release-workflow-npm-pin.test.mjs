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

/** The shell commands of a `run:` block: continuations joined, split at command separators. */
function shellCommands(run) {
  return run
    .replaceAll(/\\\r?\n/gu, " ")
    .split(/\r?\n|;|&&|\|\||\|/u)
    .map((command) => command.trim())
    .filter((command) => command.length > 0);
}

function words(command) {
  return command.split(/\s+/u).map((word) => word.replaceAll(/^["']|["']$/gu, ""));
}

function namesNpmPackage(word) {
  return word === "npm" || word.startsWith("npm@");
}

/**
 * True when a shell command makes a registry-served npm available to the job: any package tool that
 * fetches the `npm` package (global or not, pinned or not), or the npm install script. The publishing
 * npm is the one the verified Node archive bundles, so no spelling of this is acceptable.
 */
function replacesNpm(command) {
  if (NPM_INSTALL_SCRIPT.test(command)) return true;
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
      const runs = runLines(job);
      const firstNpm = runs.findIndex((run) => /(?:^|[\s;&|])(?:npm|npx)\s/u.test(run));
      if (firstNpm === -1) continue;
      const exactCheck = runs.findIndex((run) => run.includes(EXACT_TOOLCHAIN_CHECK));
      expect(exactCheck, `${label} runs npm without the exact toolchain check`).toBeGreaterThan(-1);
      expect(exactCheck, `${label} runs npm before the exact toolchain check`).toBeLessThan(
        firstNpm,
      );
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
      "node --version && sudo npm install -g npm",
      // Quoted text is treated as a command on purpose: `sh -c "..."` runs it.
      'sh -c "npm install -g npm"',
    ]) {
      expect(shellCommands(replaced).some(replacesNpm), replaced).toBe(true);
    }
    for (const ordinary of [
      "npm ci --ignore-scripts",
      "npm run build:packages",
      "npm publish --provenance",
      "npm install --global --ignore-scripts @oscharko-dev/keiko@1.0.0",
      "npm install --no-save npm-run-all@4.1.5",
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
