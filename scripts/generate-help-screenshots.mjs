#!/usr/bin/env node
// Regenerates every shipped help screenshot and its manifest (Issue #4652).
//
// The images are always captured inside the pinned Linux gates image, on every operating system: the
// fonts and the anti-aliasing of the host would otherwise end up in the guides.
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { buildHelpManifest, HELP_MANIFEST_PATH } from "./lib/help-screenshot-manifest.mjs";
import { measureHelpScreenshotSources } from "./lib/help-screenshot-sources.mjs";
import { spawnHostExecutable } from "./lib/host-command.mjs";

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
  const before = measureHelpScreenshotSources(repoRoot);
  capture(repoRoot, ["build", "gates"]);
  capture(
    repoRoot,
    ["run", "--rm", "--no-TTY", "gates", "./docker/gates/run-help-screenshots.sh"],
    checkoutFiles(repoRoot).join("\0"),
  );
  const after = measureHelpScreenshotSources(repoRoot);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    throw new Error("A source changed while the screenshots were produced. Run the command again.");
  }
  const manifest = buildHelpManifest(repoRoot, after);
  writeFileSync(join(repoRoot, HELP_MANIFEST_PATH), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const { images } = generateHelpScreenshots(process.cwd());
  console.log(`Help screenshots: ${String(images.length)} images produced.`);
}
