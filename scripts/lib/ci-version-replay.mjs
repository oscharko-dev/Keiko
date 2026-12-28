import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODING_RUNTIME_RELEASES_FILE } from "./coding-runtime-releases.mjs";
import { resolveHostExecutable } from "./host-executable.mjs";
import { expectedProductFiles, selectedRuntime, versionedLock } from "./ci-version-files.mjs";
import { generatedCutFiles } from "./ci-version-cut.mjs";

const generators = [
  "scripts/generate-support-registry-history.mjs",
  "scripts/generate-support-code-inventory.mjs",
  "scripts/generate-fixed-wire-values.mjs",
];

function regenerate(root, expected, execute) {
  // Only trusted base code runs. Only deterministic outputs are written into the
  // disposable checkout, never a package, source or generator supplied by the PR.
  execute("npm", ["ci", "--ignore-scripts"], root);
  execute(
    "node",
    ["node_modules/@typescript/native/bin/tsc", "-b", "packages/keiko-contracts"],
    root,
  );
  for (const [path, text] of expected) writeFileSync(join(root, path), text);
  for (const generator of generators) execute("node", [generator], root);
  for (const path of generatedCutFiles) expected.set(path, readFileSync(join(root, path), "utf8"));
}

function workspaceFiles(root, execute) {
  const paths = execute(
    "git",
    ["ls-tree", "-r", "--name-only", "-z", "HEAD", "--", "packages"],
    root,
  ).split("\0");
  const manifests = paths.filter((path) => /^packages\/[^/]+\/package\.json$/u.test(path));
  const sources = paths.filter((path) => /^packages\/[^/]+\/src\/version\.ts$/u.test(path));
  return { manifests: ["package.json", ...manifests], sources };
}

function reproduce(root, next, execute) {
  const before = (path) => readFileSync(join(root, path), "utf8");
  const { manifests, sources } = workspaceFiles(root, execute);
  const names = manifests.slice(1).map((path) => JSON.parse(before(path)).name);
  const runtime = selectedRuntime(
    JSON.parse(before("package.json")),
    next,
    JSON.parse(before(CODING_RUNTIME_RELEASES_FILE)),
  );
  const expected = expectedProductFiles({
    before,
    names,
    version: next.version,
    runtime,
    manifests,
    sources,
  });
  expected.set(
    "package-lock.json",
    versionedLock(before("package-lock.json"), names, next.version, runtime),
  );
  regenerate(root, expected, execute);
  return expected;
}

function host(command, args, cwd) {
  return execFileSync(resolveHostExecutable(command), args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function cloneHistory(base, cwd, root, execute) {
  // Historical replay must never see a newer release tag as an input.
  // Fetch only tags already reachable on the trusted base.
  const tags = execute("git", ["tag", "--list", "v[0-9]*", "--merged", base], cwd);
  if (!tags.trim()) throw new Error("release tags unavailable");
  execute("git", ["clone", "--shared", "--no-tags", "--no-checkout", "--quiet", cwd, root], cwd);
  const refs = tags
    .trim()
    .split("\n")
    .map((tag) => `refs/tags/${tag}:refs/tags/${tag}`);
  execute("git", ["fetch", "--quiet", "--no-tags", "origin", ...refs], root);
}

export function reproduceCut(base, next, cwd, execute = host) {
  const root = mkdtempSync(join(tmpdir(), "keiko-version-cut-"));
  try {
    cloneHistory(base, cwd, root, execute);
    execute("git", ["checkout", "--detach", "--quiet", base], root);
    return reproduce(root, next, execute);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}
