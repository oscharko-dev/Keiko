#!/usr/bin/env node
// Whether the coding runtime this pull request selects can be installed from npm. A version the
// pull request introduces may be published only after the merge; that admission is reported as not
// measured, with its reason. Every other absence fails: nothing is skipped silently.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { requiredPlatformRuntimePackageNames } from "./release-workspace-policy.mjs";

export function runtimePublication({ head, base, names, published }) {
  const introduced = [];
  for (const name of names) {
    const version = head.optionalDependencies?.[name];
    if (version === undefined) throw new Error(`the manifest does not declare ${name}`);
    if (published(name, version)) continue;
    if (base.optionalDependencies?.[name] === version) {
      throw new Error(`${name}@${version} is on the base branch but not on the npm registry`);
    }
    introduced.push(`${name}@${version}`);
  }
  return introduced;
}

// Only the registry's own "no such version" means unpublished. An outage or any other failure of
// the lookup is an error, never a reason to leave the admission out.
export function publishedOnNpm(
  name,
  version,
  run = execFileSync,
  npm = hostNpmInvocation(resolveHostExecutable("npm")),
) {
  try {
    // Windows cannot start npm.cmd directly, so the host invocation names npm's own CLI there.
    const answer = run(
      npm.command,
      [...npm.args, "view", `${name}@${version}`, "version", "--json"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
      },
    );
    return String(answer).includes(version);
  } catch (error) {
    if (String(error?.stdout ?? "").includes('"E404"')) return false;
    throw error;
  }
}

if (isMainModule(import.meta.url)) {
  const baseSha = process.env.KEIKO_CHANGE_BASE_SHA ?? "";
  if (!/^[a-f0-9]{40}$/u.test(baseSha)) throw new Error("the base commit is required");
  const base = JSON.parse(
    execFileSync("git", ["show", `${baseSha}:package.json`], { encoding: "utf8" }),
  );
  const introduced = runtimePublication({
    head: JSON.parse(readFileSync("package.json", "utf8")),
    base,
    names: requiredPlatformRuntimePackageNames,
    published: publishedOnNpm,
  });
  appendFileSync(process.env.GITHUB_OUTPUT, `measurable=${String(introduced.length === 0)}\n`);
  if (introduced.length > 0) {
    const reason = `Windows npm runtime admission NOT MEASURED: this pull request introduces ${introduced.join(", ")}, which the npm registry does not have yet. Publish the runtime and run this job again to measure it.`;
    console.log(`::warning title=Runtime admission not measured::${reason}`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${reason}\n`);
  }
}
