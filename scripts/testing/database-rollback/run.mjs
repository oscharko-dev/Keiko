// Each process loads exactly one source tree, including its workspace package exports.
// Only third-party dependencies come from the installed checkout.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

import { hasRollbackNotice } from "./notice.mjs";

const releases = new Map([
  ["1.14.0", "b94f72652f15ac0c797fcea9631ce01fdfe93913"],
  ["1.15.0", "118315456014a8508d82b4124a608910bc93b5f1"],
]);
const root = fileURLToPath(new URL("../../../", import.meta.url));
const worker = fileURLToPath(new URL("stores.mjs", import.meta.url));

function extract(directory, commit) {
  const archive = join(directory, "release.tar");
  execFileSync("git", ["archive", "-o", archive, commit, "packages", "package.json"], {
    cwd: root,
  });
  execFileSync("tar", ["-xf", archive, "-C", directory]);
}

function runPhase(source, files, version, phase, blocked = []) {
  const result = spawnSync(process.execPath, [worker, source, files, version, phase, ...blocked], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  process.stdout.write(result.stdout);
  if (result.status !== 0) throw new Error(`${version} ${phase} failed`);
  return result.stdout
    .split("\n")
    .filter((line) => line.startsWith("LOCKED "))
    .map((line) => line.split(" ")[3]);
}

function roundTrip(version, commit, directory) {
  const release = join(directory, "release");
  const files = join(directory, "files");
  const copy = join(directory, "backup");
  mkdirSync(release);
  mkdirSync(files);
  extract(release, commit);
  runPhase(release, files, version, "create");
  // Copy the entire data directory, including sidecars, after all handles have closed.
  cpSync(files, copy, { recursive: true });
  runPhase(root, files, version, "upgrade");
  const blocked = runPhase(release, files, version, "rollback");
  runPhase(root, files, version, "resume", blocked);
  if (blocked.length) runPhase(release, copy, version, "restore");
  return blocked;
}

const locked = [];
for (const [version, commit] of releases) {
  const directory = mkdtempSync(resolve(realpathSync(tmpdir()), "keiko-database-rollback-"));
  try {
    for (const file of roundTrip(version, commit, directory)) locked.push(version + " " + file);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (locked.length) {
  const text = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (!hasRollbackNotice(text, version, [...releases.keys()].at(-1))) {
    console.error(
      "FAIL",
      locked.join(", "),
      "requires a Before you update note in the upcoming CHANGELOG.md entry. Explain stopping Keiko, copying the data folder before upgrading, the database lockout and restoring the copy.",
    );
    process.exitCode = 1;
  } else {
    console.log("PASS documented database rollback", locked.join(", "));
  }
} else {
  console.log("PASS both releases can reopen their upgraded stores");
}
