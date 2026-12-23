#!/usr/bin/env node
// All-round release lab (#4857), Tier 1: install the artifact a customer receives into a fresh
// directory so the browser journeys run against it instead of the development runner.
//
//   node scripts/testing/release-lab/prepare-artifact.mjs --out <dir> [--from checkout]
//   node scripts/testing/release-lab/prepare-artifact.mjs --out <dir> --from tarball <path.tgz>
//   node scripts/testing/release-lab/prepare-artifact.mjs --out <dir> --from npm <version>
//
// `checkout` packs the already-built checkout exactly as the release does (the installable smoke's
// `--stage-release-root`), `tarball` installs a given package, and `npm` installs a published
// release, which is how a negative control runs an older release with a known customer defect.
// The install keeps optional dependencies (a customer's `npm install` does) and runs no install
// script. The result is `<dir>/artifact.json`, read by the Playwright config
// (KEIKO_E2E_ARTIFACT=<dir>/artifact.json).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256FileChunked } from "../../lib/digest.mjs";
import { assertCmdQuotable, hostCommand } from "./windows-command.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PACKAGE_NAME = "@oscharko-dev/keiko";
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const PUBLIC_REGISTRY = "https://registry.npmjs.org/";
const INSTALL_TIMEOUT_MS = 900_000;

function flagValue(argv, index, flag) {
  const value = argv[index];
  if (value === undefined || value === "" || value.startsWith("--")) {
    throw new Error(`${flag} needs a value`);
  }
  return value;
}

function readArgs(argv) {
  const options = { out: undefined, from: "checkout", source: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--out") {
      index += 1;
      options.out = flagValue(argv, index, "--out");
    } else if (argument === "--from") {
      index += 1;
      options.from = flagValue(argv, index, "--from");
      if (options.from === "tarball" || options.from === "npm") {
        index += 1;
        options.source = flagValue(argv, index, `--from ${options.from}`);
      }
    } else {
      throw new Error(`unknown argument: ${String(argument)}`);
    }
  }
  return options;
}

function validateSource(options, platform) {
  if (options.from === "checkout") return;
  if (options.from === "tarball") {
    if (options.source === undefined || !existsSync(options.source)) {
      throw new Error("--from tarball needs an existing .tgz path");
    }
    // npm.cmd runs through cmd.exe on Windows only; elsewhere the path is passed as it is.
    if (platform === "win32") assertCmdQuotable(options.source, "--from tarball path");
    return;
  }
  if (options.from === "npm") {
    if (!VERSION_PATTERN.test(options.source ?? "")) {
      throw new Error("--from npm needs an exact version such as 1.5.18");
    }
    return;
  }
  throw new Error("--from must be checkout, tarball <path> or npm <version>");
}

export function parseArgs(argv, platform = process.platform) {
  const options = readArgs(argv);
  if (options.out === undefined || options.out === "") throw new Error("--out <dir> is required");
  validateSource(options, platform);
  return options;
}

function run(command, args, cwd) {
  const host = hostCommand(command, args);
  const result = spawnSync(host.command, host.args, {
    cwd,
    encoding: "utf8",
    // SECURITY-SHELL-OK: true on win32 only, to run npm.cmd; hostCommand quotes every argument
    // and refuses one that a quoted cmd.exe argument cannot carry literally.
    shell: host.shell,
    timeout: INSTALL_TIMEOUT_MS,
  });
  if (result.status !== 0) {
    const tail = (text) => `${text ?? ""}`.split("\n").slice(-20).join("\n");
    const cause =
      result.error?.message ?? `exit ${String(result.status)}, signal ${String(result.signal)}`;
    throw new Error(
      `${command} ${args.join(" ")} failed (${cause})\n${tail(result.stdout)}\n${tail(result.stderr)}`,
    );
  }
  return result.stdout;
}

// Written before any preparation step, so a run that failed half way can be retried, and only a
// directory carrying this exact record is ever deleted.
const OWNER_MARKER = ".keiko-release-lab-output";
const OWNER_RECORD = "keiko release lab output directory\n";

function ownedByReleaseLab(out) {
  try {
    const marker = join(out, OWNER_MARKER);
    return lstatSync(marker).isFile() && readFileSync(marker, "utf8") === OWNER_RECORD;
  } catch {
    return false;
  }
}

// Compare directory identities so a different spelling (including a link in a parent
// component) cannot make the working directory or one of its parents disposable.
function containsWorkingDirectory(target) {
  let directory = realpathSync.native(process.cwd());
  for (;;) {
    const current = statSync(directory, { bigint: true });
    if (target.dev === current.dev && target.ino === current.ino) return true;
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

/**
 * The output directory is replaced on every run, so it must be new, empty, or one this tool claimed
 * before (it holds the owner record). Anything else is refused rather than deleted.
 */
export function claimOutputDirectory(destination) {
  const out = resolve(destination);
  const target = lstatSync(out, { bigint: true, throwIfNoEntry: false });
  if (dirname(out) === out || (target !== undefined && containsWorkingDirectory(target))) {
    throw new Error("refusing a filesystem root, working directory or its parent as --out");
  }
  if (target !== undefined) {
    if (target.isSymbolicLink()) {
      throw new Error(`${out} is a symbolic link; choose a real directory as --out`);
    }
    const empty = readdirSync(out).length === 0;
    if (!empty && !ownedByReleaseLab(out)) {
      throw new Error(
        `${out} is not empty and was not claimed by this release lab version; ` +
          "delete it yourself or choose another --out",
      );
    }
    if (!empty) rmSync(out, { recursive: true, force: true });
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, OWNER_MARKER), OWNER_RECORD);
}

function stageTarball(options, workDir) {
  if (options.from === "tarball") return resolve(options.source);
  if (options.from === "npm") {
    run(
      "npm",
      [
        "pack",
        `${PACKAGE_NAME}@${options.source}`,
        `--registry=${options.registry ?? PUBLIC_REGISTRY}`,
        "--silent",
      ],
      workDir,
    );
    const packed = readdirSync(workDir).find((name) => name.endsWith(".tgz"));
    if (packed === undefined) throw new Error("npm pack produced no tarball");
    return join(workDir, packed);
  }
  const destination = join(workDir, "keiko-checkout.tgz");
  // The checkout must already be built (build, prepare:bin, build:ui), as in CI.
  const env = { ...process.env, KEIKO_SMOKE_PACK_IGNORE_SCRIPTS: "1" };
  const result = spawnSync(
    process.execPath,
    [
      join(repoRoot, "scripts", "installable-package-smoke.mjs"),
      "--stage-release-root",
      destination,
    ],
    { cwd: repoRoot, encoding: "utf8", env, timeout: INSTALL_TIMEOUT_MS },
  );
  if (result.status !== 0) {
    throw new Error(`staging the checkout tarball failed\n${String(result.stderr).slice(-2000)}`);
  }
  return destination;
}

/** `registry` is for a caller whose machine reaches packages only through a gateway. */
export function prepareArtifact(options) {
  const out = resolve(options.out);
  claimOutputDirectory(out);
  const workDir = join(out, "pack");
  const installDir = join(out, "install");
  mkdirSync(workDir, { recursive: true });
  mkdirSync(installDir, { recursive: true });
  const tarball = stageTarball(options, workDir);
  const tarballSha256 = sha256FileChunked(tarball);
  if (options.sha256 !== undefined && options.sha256 !== tarballSha256) {
    throw new Error("release lab tarball does not match the staged SHA-256");
  }
  run("npm", ["init", "-y"], installDir);
  run(
    "npm",
    [
      "install",
      tarball,
      "--include=optional",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      `--registry=${options.registry ?? PUBLIC_REGISTRY}`,
    ],
    installDir,
  );
  const packageRoot = join(installDir, "node_modules", "@oscharko-dev", "keiko");
  const bin = join(packageRoot, "dist", "cli", "index.js");
  if (!existsSync(bin)) throw new Error(`installed package has no CLI at ${bin}`);
  const { version } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  assertInstalledArchive({ installDir, tarball, tarballSha256, version });
  const record = {
    schemaVersion: 1,
    from: options.from,
    productVersion: version,
    tarballSha256,
    bin,
    installDir,
  };
  writeFileSync(join(out, "artifact.json"), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

function assertInstalledArchive({ installDir, tarball, tarballSha256, version }) {
  const { packages } = JSON.parse(readFileSync(join(installDir, "package-lock.json"), "utf8"));
  const installed = packages?.[`node_modules/${PACKAGE_NAME}`];
  const archive = readFileSync(tarball);
  const actualSha256 = createHash("sha256").update(archive).digest("hex");
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  if (
    actualSha256 !== tarballSha256 ||
    installed?.version !== version ||
    installed.integrity !== integrity
  ) {
    throw new Error("release lab could not verify the installed archive's npm integrity");
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const record = prepareArtifact(parseArgs(process.argv.slice(2)));
    process.stdout.write(
      `release-lab: installed ${PACKAGE_NAME} ${record.productVersion} (${record.from})\n`,
    );
  } catch (error) {
    process.stderr.write(
      `release-lab: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
