#!/usr/bin/env node
// ADR-0178 D10: the portable-assets steps around the release files a release pull request builds.
//
//   (no argument)          on the pull request: whether this one has to build them; on the stable
//                          tag: which pull-request run could provide them
//   --list <root> <list>   on the pull request: name every built file with its digest
//   --verify <root> <list> on the stable tag: the list is attested by that pull request's run and
//                          the downloaded files are the listed ones
//
// Any other argument is refused: the workflow reads exit 0 of --verify as "the files verified".
//
// The decisions live in scripts/lib/release-prebuild.mjs and release-prebuild-files.mjs.

import { resolve } from "node:path";

import { publicationChannel } from "./lib/release-channel.mjs";
import { spawnHostExecutable } from "./lib/host-command.mjs";
import { runReleaseAutomationCli } from "./lib/release-automation-cli.mjs";
import {
  assertFilesMatchList,
  assertListAttested,
  writeFileDigestList,
} from "./lib/release-prebuild-files.mjs";
import { reviewedRoot, prebuildOwed, resolveReleasePrebuild } from "./lib/release-prebuild.mjs";
import {
  classifyRegistryVersionResult,
  registryVersionProbeArgs,
} from "./lib/npm-registry-observation.mjs";

function documentAt(runGit, commit, path) {
  const name = String(commit) + ":" + path;
  const shown = runGit(["show", name]);
  if (shown.status !== 0) throw new Error(path + " of " + String(commit) + " could not be read");
  return JSON.parse(String(shown.stdout));
}

function stagedChannel(read, manifest) {
  const catalog = read("release-impact.catalog.json");
  return publicationChannel(catalog.entries, manifest);
}

// An unreadable registry fails the job: guessing "published" would leave the release without files.
function unpublishedOnNpm(manifest, runCurl) {
  const probe = registryVersionProbeArgs(manifest, "https://registry.npmjs.org/");
  const answer = classifyRegistryVersionResult(manifest, runCurl(probe));
  if (answer.kind === "missing") return true;
  if (answer.kind === "available") return false;
  throw new Error("npm could not say whether " + manifest.version + " is published");
}

function pullRequestPlan(env, runGit, runCurl) {
  const base = (path) => documentAt(runGit, env.KEIKO_BASE_SHA, path);
  const head = (path) => documentAt(runGit, env.KEIKO_BUILD_SHA, path);
  const before = base("package.json");
  const after = head("package.json");
  const owed = prebuildOwed({
    repository: env.GITHUB_REPOSITORY,
    headRepository: env.KEIKO_HEAD_REPOSITORY,
    baseVersion: before.version,
    headVersion: after.version,
    unpublished: () => unpublishedOnNpm(after, runCurl),
    maintenance: () =>
      before.name === after.name &&
      stagedChannel(base, before) === "next" &&
      stagedChannel(head, after) === "latest",
  });
  return {
    line: owed
      ? "Release pull request: this run builds the release files."
      : "Not a release pull request: nothing to build here.",
    outputs: `build=${String(owed)}\n`,
  };
}

function tagPlan(env, runGh, resolver = resolveReleasePrebuild) {
  const built = resolver({
    runGh,
    repository: env.GITHUB_REPOSITORY,
    sha: env.GITHUB_SHA,
  });
  if (!built.found) {
    return {
      line: `The stable tag requires the attested release PR archive: ${built.reason}.`,
      outputs: built.waitingFor ? "waiting-for=" + String(built.waitingFor) + "\n" : "",
    };
  }
  return {
    line: `Pull-request run ${String(built.runId)} built the identical tree on ${built.commitSha}.`,
    outputs: [
      `number=${String(built.number)}`,
      `run-id=${String(built.runId)}`,
      `run-attempt=${String(built.runAttempt)}`,
      `commit-sha=${built.commitSha}`,
      `stage-artifact-ids=${(built.stageArtifactIds ?? []).join(",")}`,
      `npm-artifact-id=${String(built.npmArtifactId)}`,
      `digest-artifact-id=${String(built.digestArtifactId ?? "")}`,
      "",
    ].join("\n"),
  };
}

export function releasePrebuildPlan({ env, runGh, runGit, runCurl }) {
  return env.GITHUB_EVENT_NAME === "pull_request"
    ? pullRequestPlan(env, runGit, runCurl)
    : tagPlan(env, runGh);
}

function verifyProvenance({ env, runGh, listPath }) {
  assertListAttested({
    runGh,
    repository: env.GITHUB_REPOSITORY,
    listPath,
    number: Number(env.KEIKO_PREBUILD_NUMBER),
    headSha: env.KEIKO_PREBUILD_COMMIT,
    releasedSha: env.GITHUB_SHA,
    runId: env.KEIKO_PREBUILD_RUN_ID,
    runAttempt: env.KEIKO_PREBUILD_RUN_ATTEMPT,
  });
}

export async function verifyReleasePrebuild({ env, runGh, root, listPath }) {
  verifyProvenance({ env, runGh, listPath });
  await assertFilesMatchList(root, listPath);
  return { line: "Taking the release files the release pull request built: they are attested." };
}

const ROOT_MODES = new Set(["--verify-root", "--root-only"]);
const MODES = new Set([undefined, "--list", "--verify", ...ROOT_MODES]);

function tokenGh(env) {
  const ghEnv = { ...env, GH_TOKEN: env.GITHUB_TOKEN };
  return (args) => spawnHostExecutable("gh", args, { env: ghEnv });
}

function rootMode(mode, root, listPath, env, runGh) {
  if (mode === "--verify-root") {
    if (!root || listPath) throw new Error("expected only the reviewed npm root");
    verifyProvenance({ env, runGh, listPath: root });
    return 0;
  }
  if (
    env.GITHUB_EVENT_NAME !== "push" ||
    !/^refs\/tags\/v\d+\.\d+\.\d+$/u.test(env.GITHUB_REF) ||
    root ||
    listPath
  )
    throw new Error("root-only admission requires a stable tag push");
  return runReleaseAutomationCli("release-prebuild", () => tagPlan(env, runGh, reviewedRoot));
}

export async function main(argv, { env = process.env, runGh = tokenGh(env) } = {}) {
  const [mode, root, listPath, extra] = argv;
  if (!MODES.has(mode) || extra !== undefined) {
    throw new TypeError(`unsupported argument ${String(MODES.has(mode) ? extra : mode)}`);
  }
  if (ROOT_MODES.has(mode)) return rootMode(mode, root, listPath, env, runGh);
  if (mode === "--list") {
    await writeFileDigestList(root, listPath);
    return 0;
  }
  if (mode === "--verify") {
    // The file check is asynchronous; the reporter below is not.
    const report = await verifyReleasePrebuild({ env, runGh, root, listPath });
    process.stdout.write(`${report.line}\n`);
    return 0;
  }
  return runReleaseAutomationCli("release-prebuild", ({ env, runGh }) =>
    releasePrebuildPlan({
      env,
      runGh,
      runGit: (args) => spawnHostExecutable("git", args),
      runCurl: (args) => spawnHostExecutable("curl", args),
    }),
  );
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exitCode = await main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`release-prebuild: ${error.message}\n`);
    return 1;
  });
}
