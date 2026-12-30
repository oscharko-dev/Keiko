#!/usr/bin/env node
// Points the README's "Download Next" link at the version npm serves as `next`. Run it after a
// publication: it writes only a release that is public and carries downloads, so the link never
// leads nowhere. The README change goes into the next pull request.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnHostExecutable } from "./lib/host-command.mjs";
import { parseStableVersion } from "./lib/stable-version.mjs";

const REPOSITORY = "oscharko-dev/Keiko";
const PACKAGE = "@oscharko-dev/keiko";
const BLOCK = /(<!-- next-release -->)([\s\S]*?)(<!-- \/next-release -->)/gu;

export function nextLink(version) {
  return `<a href="https://github.com/${REPOSITORY}/releases/tag/v${version}"><strong>Download Next</strong></a>`;
}

export function withNextLink(readme, version) {
  if (parseStableVersion(version) === undefined)
    throw new Error(`not a stable version: ${version}`);
  if ([...readme.matchAll(BLOCK)].length !== 1)
    throw new Error("README.md needs exactly one next-release block");
  return readme.replace(BLOCK, (_, open, __, close) => `${open}${nextLink(version)}${close}`);
}

function output(command, args) {
  const result = spawnHostExecutable(command, args, { encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`${command} failed: ${String(result.stderr ?? "").trim()}`);
  return String(result.stdout);
}

export function updateNextLink({ path, run = output }) {
  const version = run("npm", ["view", PACKAGE, "dist-tags.next"]).trim();
  // REST, not `gh release view`: that one needs GraphQL. A draft has no tag to answer for.
  const release = JSON.parse(run("gh", ["api", `repos/${REPOSITORY}/releases/tags/v${version}`]));
  if (release.draft !== false || release.assets.length === 0)
    throw new Error(`v${version} has no public downloads yet; the link stays as it is`);
  const before = readFileSync(path, "utf8");
  const after = withNextLink(before, version);
  if (after !== before) writeFileSync(path, after);
  return { version, changed: after !== before };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { version, changed } = updateNextLink({ path: resolve(root, "README.md") });
  console.log(`readme-next-link: ${changed ? "now" : "already"} v${version}`);
}
