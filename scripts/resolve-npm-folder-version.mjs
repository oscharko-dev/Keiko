#!/usr/bin/env node
// Decides which version the npm folder package qualification runs for, and whether npm and the
// product releases hold it (.github/workflows/npm-folder-qualify.yml, job `resolve`).
//
// Only a confirmed absence may skip the native legs of a pull request: the package cannot be built
// for a version npm does not hold yet. A registry or GitHub outage says nothing about the version,
// so it fails the job; read as "not published" it would skip every native leg and look green.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { spawnHostExecutable } from "./lib/host-command.mjs";
import { npmHasVersion, releaseExists } from "./lib/release-candidate.mjs";
import { runReleaseAutomationCli } from "./lib/release-automation-cli.mjs";

const STABLE_VERSION = /^\d+\.\d+\.\d+$/u;
const PUBLIC_REGISTRY = "--registry=https://registry.npmjs.org/";

function absenceReason({ packageName, repository, runGh, runNpm, version }) {
  if (!npmHasVersion(runNpm, packageName, version))
    return `npm does not hold ${packageName}@${version}`;
  if (!releaseExists(runGh, repository, `v${version}`))
    return `the product release v${version} does not exist`;
  return undefined;
}

/** Returns the job outputs and the report line; throws when the version cannot be qualified. */
export function resolveNpmFolderVersion({ env, rootPackage, runGh, runNpm }) {
  const version = env.REQUESTED_VERSION || rootPackage.version;
  if (!STABLE_VERSION.test(version)) throw new Error("version must be x.y.z");
  const reason = absenceReason({
    packageName: rootPackage.name,
    repository: env.GITHUB_REPOSITORY,
    runGh,
    runNpm: (args) => runNpm([...args, PUBLIC_REGISTRY]),
    version,
  });
  if (reason !== undefined && env.GITHUB_EVENT_NAME !== "pull_request")
    throw new Error(`${reason}; an npm folder package can only be built for a published version`);
  return {
    line:
      reason === undefined
        ? `npm folder qualification runs for ${version}.`
        : `npm folder qualification skipped: ${reason}, so the builder cannot resolve this version. It runs once the version is published.`,
    outputs: `version=${version}\npublishable=${String(reason === undefined)}\n`,
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exitCode = runReleaseAutomationCli("resolve-npm-folder-version", ({ env, runGh }) =>
    resolveNpmFolderVersion({
      env,
      rootPackage: JSON.parse(readFileSync("package.json", "utf8")),
      runGh,
      runNpm: (args) => spawnHostExecutable("npm", args, { env }),
    }),
  );
}
