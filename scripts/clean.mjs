// Graph-derived clean: discover every workspace package's emit directory from the
// root workspace manifest and delete it, plus root dist/ and coverage/.
//
// Per-package emit conventions:
//   - keiko-* tsc packages emit to dist/
//   - keiko-ui emits tsc output to dist/ and Next.js output to .next/ and out/

import { lstat, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const ROOT_TARGETS = ["dist", "coverage"];
const UI_TARGETS = ["dist", ".next", "out"];

import { collectWorkspacePackages } from "./workspace-graph.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

function isWithin(rootPath, candidatePath) {
  const relativePath = relative(rootPath, candidatePath);
  return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

function parseArgs(argv) {
  const rootArg = argv.find((arg) => arg.startsWith("--root="));
  return {
    root: resolve(rootArg ? rootArg.slice("--root=".length) : process.cwd()),
  };
}

export async function planCleanTargets(root) {
  const packages = await collectWorkspacePackages(root);
  const targets = ROOT_TARGETS.map((target) => join(root, target));
  for (const pkg of packages) {
    if (pkg.name === "@oscharko-dev/keiko-ui") {
      for (const target of UI_TARGETS) {
        targets.push(join(pkg.dir, target));
      }
      continue;
    }
    targets.push(join(pkg.dir, "dist"));
  }
  return targets;
}

export async function rmIfExistsSafe(rootReal, targetPath) {
  const stats = await lstat(targetPath).catch(() => null);
  if (!stats) {
    return false;
  }
  // A non-link target is judged by its real parent directory, so a root reached through a
  // symlinked prefix (macOS /var -> /private/var) compares in the same real-path space as
  // rootReal, while a symlinked parent that escapes the repository is still refused.
  const resolvedTarget = stats.isSymbolicLink()
    ? await realpath(targetPath)
    : join(await realpath(dirname(resolve(targetPath))), basename(targetPath));
  if (!isWithin(rootReal, resolvedTarget)) {
    throw new Error(
      `refusing to delete path outside repository: ${targetPath} -> ${resolvedTarget}`,
    );
  }
  await rm(targetPath, { recursive: true, force: true });
  console.log(`removed ${targetPath}`);
  return true;
}

export async function main(argv = process.argv.slice(2)) {
  const { root } = parseArgs(argv);
  const rootReal = await realpath(root);
  const targets = await planCleanTargets(root);
  for (const target of targets) {
    await rmIfExistsSafe(rootReal, target);
  }
}

const invokedDirectly = startedDirectly(import.meta);
if (invokedDirectly) {
  await main();
}
