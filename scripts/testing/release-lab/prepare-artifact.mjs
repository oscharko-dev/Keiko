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
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertCmdQuotable, hostCommand } from "./windows-command.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const PACKAGE_NAME = "@oscharko-dev/keiko";
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const INSTALL_TIMEOUT_MS = 900_000;

export function flagValue(argv, index, flag) {
  const value = argv[index + 1];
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
      options.out = flagValue(argv, index, "--out");
      index += 1;
    } else if (argument === "--from") {
      options.from = flagValue(argv, index, "--from");
      index += 1;
      if (options.from === "tarball" || options.from === "npm") {
        options.source = flagValue(argv, index, `--from ${options.from}`);
        index += 1;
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
  const marker = join(out, OWNER_MARKER);
  return lstatIfPresent(marker)?.isFile() === true && readFileSync(marker, "utf8") === OWNER_RECORD;
}

function artifactPaths(out) {
  const installDir = join(out, "install");
  const packageRoot = join(installDir, "node_modules", "@oscharko-dev", "keiko");
  return { installDir, packageRoot, bin: join(packageRoot, "dist", "cli", "index.js") };
}

function matchesArtifactRecord(record, { installDir, bin }) {
  return (
    record?.schemaVersion === 1 &&
    ["checkout", "tarball", "npm"].includes(record.from) &&
    typeof record.productVersion === "string" &&
    VERSION_PATTERN.test(record.productVersion) &&
    record.installDir === installDir &&
    record.bin === bin
  );
}

function verifyOldRecord(out) {
  const file = join(out, "artifact.json");
  const stat = lstatIfPresent(file);
  if (!stat) return;
  const invalid = () =>
    new Error("The output directory has an invalid artifact record; choose another --out.");
  if (!stat.isFile()) throw invalid();
  let record;
  try {
    record = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw invalid();
  }
  if (!matchesArtifactRecord(record, artifactPaths(out))) throw invalid();
}

/**
 * The output directory is replaced on every run, so it must be new, empty, or one this tool claimed
 * before (it holds the owner record). Anything else is refused rather than deleted.
 */
export function claimOutputDirectory(out) {
  const path = resolve(out);
  if (assertLabOutputPath(path)) resetExistingDirectory(path);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, OWNER_MARKER), OWNER_RECORD);
}

export function assertLabOutputPath(out) {
  const path = resolve(out);
  const stat = lstatIfPresent(path);
  if (!stat) return false;
  if (stat.isSymbolicLink())
    throw new Error(`${path} is a symbolic link; choose a real directory as --out`);
  if (!stat.isDirectory()) throw new Error("--out must name a directory");
  const canonical = realpathSync(path);
  if (canonical === parse(canonical).root || canonical === realpathSync(process.cwd())) {
    throw new Error(
      "Choose a dedicated --out directory outside the filesystem root and working directory itself.",
    );
  }
  return true;
}

function resetExistingDirectory(path) {
  if (readdirSync(path).length === 0) return;
  if (!ownedByReleaseLab(path)) {
    throw new Error(
      `${path} is not empty and was not claimed by this release lab version; choose another --out`,
    );
  }
  verifyOldRecord(path);
  rmSync(path, { recursive: true, force: true });
}

function lstatIfPresent(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function assertCheckoutBuilt(root) {
  if (
    lstatIfPresent(join(root, "dist"))?.isDirectory() &&
    lstatIfPresent(join(root, "dist", "ui", "static", "index.html"))?.isFile()
  )
    return;
  throw new Error(
    "The checkout is missing built artifacts. Run npm run build && npm run prepare:bin && npm run build:ui first.",
  );
}

function stageTarball(options, workDir, npmConfig) {
  if (options.from === "tarball") return resolve(options.source);
  if (options.from === "npm") {
    run("npm", ["pack", `${PACKAGE_NAME}@${options.source}`, "--silent", ...npmConfig], workDir);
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

export function prepareArtifact(options) {
  const out = resolve(options.out);
  if (options.from === "checkout") assertCheckoutBuilt(repoRoot);
  claimOutputDirectory(out);
  const workDir = join(out, "pack");
  const { installDir, packageRoot, bin } = artifactPaths(out);
  mkdirSync(workDir, { recursive: true });
  mkdirSync(installDir, { recursive: true });
  const npmConfig = [];
  if (options.from === "npm") {
    const configPath = join(workDir, "lab.npmrc");
    writeFileSync(configPath, "");
    npmConfig.push("--userconfig", configPath);
  }
  const tarball = stageTarball(options, workDir, npmConfig);
  run("npm", ["init", "-y", ...npmConfig], installDir);
  run(
    "npm",
    ["install", tarball, "--ignore-scripts", "--no-audit", "--no-fund", ...npmConfig],
    installDir,
  );
  if (!existsSync(bin)) throw new Error(`installed package has no CLI at ${bin}`);
  const { version } = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const record = {
    schemaVersion: 1,
    from: options.from,
    productVersion: version,
    bin,
    installDir,
  };
  writeFileSync(join(out, "artifact.json"), `${JSON.stringify(record, null, 2)}\n`);
  return record;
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
