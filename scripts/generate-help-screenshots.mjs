#!/usr/bin/env node
// Captures every window picture for the illustrated handbook (Issues #4652 and #4711). The product
// ships no picture, so the output folder is not committed and no gate reads it (#4709).
//
// The images are always captured inside the pinned Linux gates image, on every operating system: the
// fonts and the anti-aliasing of the host would otherwise end up in the pictures.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { spawnHostExecutable } from "./lib/host-command.mjs";

export const HELP_OUTPUT_ROOT = "tests/e2e/help-screenshots/output";
const COMPOSE = ["compose", "-f", "docker/gates/docker-compose.yml"];

function run(command, args, options) {
  const result = spawnHostExecutable(command, args, options);
  if (result.error !== undefined) {
    throw new Error(`${command} could not be started; the help screenshots need it.`, {
      cause: result.error,
    });
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0]} failed (${String(result.status)}).`);
  }
  return result.stdout;
}

function docker(repoRoot, args, input) {
  run("docker", [...COMPOSE, ...args], {
    cwd: repoRoot,
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"],
  });
}

/** The working tree as it is now, including new files; a file deleted on disk is left out. */
export function checkoutFiles(repoRoot) {
  const listed = run("git", ["ls-files", "-z", "-co", "--exclude-standard"], { cwd: repoRoot });
  const paths = listed.split("\0").filter((path) => path !== "");
  return [...new Set(paths)].filter((path) => existsSync(join(repoRoot, path)));
}

export function generateHelpScreenshots(repoRoot, capture = docker) {
  capture(repoRoot, ["build", "gates"]);
  capture(
    repoRoot,
    ["run", "--rm", "--no-TTY", "gates", "./docker/gates/run-help-screenshots.sh"],
    checkoutFiles(repoRoot).join("\0"),
  );
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  generateHelpScreenshots(process.cwd());
  console.log(`Help screenshots: written to ${HELP_OUTPUT_ROOT}/.`);
}
