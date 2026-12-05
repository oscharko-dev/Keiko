import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  EXPECTED_EXACT_TOOLCHAINS,
  EXPECTED_NODE_BASELINE,
  EXPECTED_NPM_ENGINE,
  EXPECTED_PACKAGE_MANAGER,
} from "../check-runtime-toolchain.mjs";

const WORKFLOWS_DIR = resolve(import.meta.dirname, "..", "..", ".github", "workflows");
const EXACT_TOOLCHAIN_CHECK = "node scripts/check-runtime-toolchain.mjs --exact";
// npm trusted publishing needs this CLI version or newer (ADR-0130).
const OIDC_MINIMUM_NPM = [11, 5, 1];
// Any spelling that makes a registry-served npm the npm of the job: a global install of the `npm`
// package through npm itself, npx or corepack.
const NPM_REPLACEMENT =
  /\bnpm\s+(?:install|i|add|update|upgrade)\b[^\n]*(?:--global|-g)\b[^\n]*\bnpm(?:@|\s|$)|\bnpm\s+(?:install|i|add|update|upgrade)\b[^\n]*\bnpm@[^\n]*(?:--global|-g)\b|\bnpx\b[^\n]*\bnpm@|\bcorepack\b[^\n]*\bnpm@/u;

function workflows() {
  return readdirSync(WORKFLOWS_DIR)
    .filter((name) => name.endsWith(".yml"))
    .map((name) => ({ name, document: parse(readFileSync(resolve(WORKFLOWS_DIR, name), "utf8")) }));
}

function holdsPublishAuthority(job) {
  return job?.permissions?.["id-token"] === "write";
}

function runLines(job) {
  return (job.steps ?? []).map((step) => (typeof step.run === "string" ? step.run : ""));
}

/** Every job that can mint an OIDC token, as `[label, job]`. */
function publishAuthorityJobs() {
  return workflows().flatMap(({ name, document }) =>
    Object.entries(document.jobs ?? {})
      .filter(([, job]) => holdsPublishAuthority(job))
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
      for (const run of runLines(job)) {
        expect(NPM_REPLACEMENT.test(run), `${label}: ${run.split("\n")[0]}`).toBe(false);
      }
    }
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
      "npx --yes npm@11.20.0 publish",
      "corepack prepare npm@11.20.0 --activate",
    ]) {
      expect(NPM_REPLACEMENT.test(replaced), replaced).toBe(true);
    }
    for (const ordinary of [
      "npm ci --ignore-scripts",
      "npm run build:packages",
      "npm publish --provenance",
      "npm install --global --ignore-scripts @oscharko-dev/keiko@1.0.0",
      "node scripts/check-runtime-toolchain.mjs --exact",
    ]) {
      expect(NPM_REPLACEMENT.test(ordinary), ordinary).toBe(false);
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
