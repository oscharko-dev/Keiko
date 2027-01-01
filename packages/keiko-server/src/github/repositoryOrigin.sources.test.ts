// `githubRepositoryOrigin` alone decides what counts as GitHub. A delivery reader that compares with
// the text "github.com" again would leave out every connected server, so none may name it in code.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const SOURCE_ROOT = join(import.meta.dirname, "..");
const TEST_SOURCE = /(?:test|TestSupport|-support|_support)\.ts$/iu;

/** Lines that name github.com for another reason than to recognise a repository's server. */
const ADMITTED = [
  /^const KEIKO_GENERATED_FOOTER = /u,
  /^"https:\/\/github\.com\/BurntSushi\/ripgrep\/releases\/download\//u,
  /^"A draft pull request can only be opened where /u,
];

function productionSources(folder: string): readonly string[] {
  return readdirSync(join(SOURCE_ROOT, folder)).filter(
    (name) => name.endsWith(".ts") && !TEST_SOURCE.test(name),
  );
}

const NAMES_GITHUB_COM = /\bgithub\.com\b/u;

function codeNamingGitHubCom(path: string): readonly string[] {
  return readFileSync(path, "utf8")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => NAMES_GITHUB_COM.test(line) && !/^(?:\/\/|\/?\*)/u.test(line))
    .filter((line) => !ADMITTED.some((admitted) => admitted.test(line)));
}

// These decide by name or see github.com alone; only the origin rule and what it admits may use them.
const BY_NAME = /\b(?:githubComRepositoryOrigin|githubOwnerAndRepoFromRemoteUrl)\b/u;
const BY_NAME_ADMITTED = new Set([
  // An unreadable github.com remote is drift, never a missing connection.
  "productionDraftDeliveryDependencies.ts",
  // Only without a connector, where no provider exists and the reading stays unavailable.
  "branchProtectionPreflight.ts",
  // The fallback of a reader composed without a resolver; `deps.test.ts` holds the compositions.
  "gitChangeSnapshotService.ts",
  "verifiedRepositoryIdentity.ts",
]);

const FOLDERS = [".", "editor", "gitDelivery", "coding-context", "coding-runtime"];

it.each(FOLDERS)("asks the one origin rule in %s, never a github.com-only reader", (folder) => {
  const users = productionSources(folder).filter((name) =>
    BY_NAME.test(readFileSync(join(SOURCE_ROOT, folder, name), "utf8")),
  );
  expect(users.filter((name) => !BY_NAME_ADMITTED.has(name))).toEqual([]);
});

it.each(["gitDelivery", "coding-context", "coding-runtime"])(
  "leaves the choice of server to the one origin rule in %s",
  (folder) => {
    const sources = productionSources(folder);
    expect(sources.length).toBeGreaterThan(10);
    const offenders = sources.filter(
      (name) => codeNamingGitHubCom(join(SOURCE_ROOT, folder, name)).length > 0,
    );
    expect(offenders).toEqual([]);
  },
);
