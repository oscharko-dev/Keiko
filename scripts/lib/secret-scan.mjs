// The pull request's secret scan (the ci.yml job `secret-scan`) for the quick check before a push:
// the same Gitleaks release, the repository's own .gitleaks.toml, redacted output, and both scans of
// that job, over the commits of the branch and over the one commit a squash merge would add to `dev`.

import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";

import { parse } from "yaml";

import { resolveHostExecutable } from "./host-executable.mjs";

/**
 * The official archives of the release ci.yml pins, with their published SHA-256. The version and
 * the Linux x64 digest are read from ci.yml; this table holds the machines the job does not run on.
 */
export const ARCHIVES = Object.freeze({
  version: "8.30.1",
  "darwin-arm64": {
    name: "darwin_arm64.tar.gz",
    sha256: "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
  },
  "darwin-x64": {
    name: "darwin_x64.tar.gz",
    sha256: "dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709",
  },
  "linux-arm64": {
    name: "linux_arm64.tar.gz",
    sha256: "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
  },
  "win32-arm64": {
    name: "windows_arm64.zip",
    sha256: "b95f5e4f5c425cedca7ee203d9afd29597e692c4924a12ed42f970537c72cc0f",
  },
  "win32-x64": {
    name: "windows_x64.zip",
    sha256: "d29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e",
  },
});

const RELEASES = "https://github.com/gitleaks/gitleaks/releases/download";
const FLAGS = Object.freeze(["--redact=100", "--no-banner", "--timeout=120"]);
// `git commit-tree` needs an identity. The probe commit is never referenced or pushed.
const PROBE_IDENTITY = Object.freeze({
  GIT_AUTHOR_NAME: "keiko-ci",
  GIT_AUTHOR_EMAIL: "ci@keiko.invalid",
  GIT_COMMITTER_NAME: "keiko-ci",
  GIT_COMMITTER_EMAIL: "ci@keiko.invalid",
});

/** The version and digest the job pins, or undefined when ci.yml has no secret scan. */
function scanPins(workflow) {
  const job = parse(workflow).jobs?.["secret-scan"];
  if (job === undefined) return undefined;
  if (job?.env?.GITLEAKS_VERSION === undefined) {
    throw new Error("ci.yml has a secret-scan job that pins no Gitleaks version.");
  }
  return job.env;
}

/** How the job has Git read the range. A scan without both settings is no scan. */
function readSettingsOf(env) {
  const logOptions = String(env.GITLEAKS_LOG_OPTS ?? "");
  const attrSource = String(env.GIT_ATTR_SOURCE ?? "");
  if (logOptions === "" || attrSource === "") {
    throw new Error("ci.yml sets no GITLEAKS_LOG_OPTS and GIT_ATTR_SOURCE for the secret scan.");
  }
  return { logOptions, attrSource };
}

/**
 * The archive this machine needs and how the job has Git read the range, or undefined when ci.yml
 * has no secret scan.
 */
export function scannerFor(workflow, platform) {
  const env = scanPins(workflow);
  if (env === undefined) return undefined;
  const version = String(env.GITLEAKS_VERSION);
  const { logOptions, attrSource } = readSettingsOf(env);
  if (platform === "linux-x64") {
    const sha256 = String(env.GITLEAKS_LINUX_X64_SHA256);
    return { version, logOptions, attrSource, name: "linux_x64.tar.gz", sha256 };
  }
  if (version !== ARCHIVES.version) {
    throw new Error(`ci.yml pins Gitleaks ${version}: add its digests to lib/secret-scan.mjs.`);
  }
  const archive = ARCHIVES[platform];
  if (archive === undefined) throw new Error(`No pinned Gitleaks archive for ${platform}.`);
  return { version, logOptions, attrSource, ...archive };
}

function must(result, what) {
  if (result.status === 0) return result.stdout?.trim() ?? "";
  const reason = result.stderr?.trim() || result.error?.message || `exit ${String(result.status)}`;
  throw new Error(`${what} failed: ${reason}`);
}

function digestOf(file) {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/** The verified archive, from the cache or downloaded into it. */
function archiveOf(scanner, { cache, cwd, run }) {
  const file = join(cache, `${scanner.version}_${scanner.name}`);
  if (digestOf(file) === scanner.sha256) return file;
  mkdirSync(cache, { recursive: true });
  const part = `${file}.${randomUUID()}`;
  const url = `${RELEASES}/v${scanner.version}/gitleaks_${scanner.version}_${scanner.name}`;
  const curl = resolveHostExecutable("curl", { workspaceRoot: cwd });
  const secure = ["--proto", "=https", "--proto-redir", "=https", "--retry", "3"];
  secure.push("--retry-all-errors");
  const args = ["--fail", "--silent", "--show-error", "--location", ...secure, url, "-o", part];
  try {
    must(run(curl, args, { encoding: "utf8" }), "Downloading Gitleaks");
    if (digestOf(part) !== scanner.sha256) {
      throw new Error("The downloaded Gitleaks archive does not have the pinned SHA-256.");
    }
    renameSync(part, file);
  } finally {
    rmSync(part, { force: true });
  }
  return file;
}

/** Windows ships a tar that reads zip files; a tar from Git for Windows does not. */
function tarProgram(cwd) {
  if (process.platform !== "win32") {
    return resolveHostExecutable("tar", { workspaceRoot: cwd });
  }
  return join(process.env.SystemRoot ?? String.raw`C:\Windows`, "System32", "tar.exe");
}

/**
 * The environment of the job's runner: no Git or Gitleaks setting of this user or shell. Git would
 * otherwise colour or filter what the scanner reads, and the scanner then reports nothing and exits 0.
 */
function jobEnvironment(folder) {
  const settings = join(folder, "gitconfig");
  writeFileSync(settings, "");
  const inherited = Object.entries(process.env).filter(
    ([name]) => !/^(?:GIT|GITLEAKS)_/iu.test(name),
  );
  return {
    ...Object.fromEntries(inherited),
    ...PROBE_IDENTITY,
    GIT_CONFIG_GLOBAL: settings,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    XDG_CONFIG_HOME: folder,
  };
}

/** A fresh checkout of HEAD, as the job has one: no local setting, attribute or untracked file. */
function freshCheckout({ cwd, folder, env, run }) {
  const git = resolveHostExecutable("git", { workspaceRoot: cwd });
  const options = { env, encoding: "utf8", maxBuffer: 2 ** 26 };
  const at = (directory, ...args) =>
    must(run(git, args, { ...options, cwd: directory }), `git ${args[0]}`);
  const checkout = join(folder, "checkout");
  const head = at(cwd, "rev-parse", "HEAD");
  at(cwd, "clone", "--quiet", "--shared", "--no-checkout", ".", checkout);
  at(checkout, "checkout", "--quiet", "--detach", head);
  return { checkout, options, inCheckout: (...args) => at(checkout, ...args) };
}

/**
 * The fewest commits of a range the scanner has to read: those that add lines of text, and those that
 * add a file Git calls binary, whose lines it does not number although the job's options hand them
 * over as text. A change to an existing binary file is left out, as numstat cannot tell it from a new
 * mode or name.
 */
function commitsAdding(inCheckout, range) {
  const commits = (added, ...filter) =>
    inCheckout("log", "--numstat", "--format=%x01%H", ...filter, range)
      .split("\u0001")
      .filter((commit) => added.test(commit))
      .map((commit) => commit.split("\n", 1)[0]);
  const binary = commits(/^-\t-\t/mu, "--diff-filter=A");
  return new Set([...commits(/^[1-9]\d*\t/mu), ...binary]).size;
}

/**
 * Whether a scan failed to read the range. Gitleaks exits 0 when `git log` gives it nothing or only
 * a part, and says so only in its error lines, or not at all when Git dies silently. It counts every
 * commit that adds content, so a count below `commitsAdding` means the range was not read.
 */
function unread(output, adding) {
  const plain = stripVTControlCharacters(output);
  const counted = Number(/\b(\d+) commits scanned\b/u.exec(plain)?.[1] ?? 0);
  return /\bERR\b/u.test(plain) || counted < adding;
}

/** Both scans of the job; returns the exit code and what they printed. */
function scan(gitleaks, { base, cwd, folder, logOptions, attrSource, run }) {
  const env = { ...jobEnvironment(folder), GIT_ATTR_SOURCE: attrSource };
  const { checkout, options, inCheckout } = freshCheckout({ cwd, folder, env, run });
  if (inCheckout("rev-parse", "--is-shallow-repository") === "true") {
    throw new Error("This clone is shallow. Run: git fetch --unshallow");
  }
  const tree = inCheckout("rev-parse", "HEAD^{tree}");
  const squash = inCheckout("commit-tree", tree, "-p", base, "-m", "squash-equivalent scan probe");
  const results = ["HEAD", squash].map((head) => {
    const range = `${base}..${head}`;
    const adding = commitsAdding(inCheckout, range);
    const args = ["git", ...FLAGS, `--log-opts=${logOptions} ${range}`, "."];
    const { status, stdout, stderr } = run(gitleaks, args, { ...options, cwd: checkout });
    const output = `${stdout ?? ""}${stderr ?? ""}`;
    return { output, clean: status === 0 && !unread(output, adding) };
  });
  const output = results.map((result) => result.output).join("");
  return { code: results.every(({ clean }) => clean) ? 0 : 1, output };
}

/**
 * Runs the job's scan on `base..HEAD`. A scan that cannot run is red with its reason, never skipped.
 * Returns undefined only when ci.yml has no secret scan.
 */
export function secretScan({ base, cwd, workflow, platform, cache, run = spawnSync }) {
  const started = Date.now();
  let folder;
  try {
    const scanner = scannerFor(workflow, platform ?? `${process.platform}-${process.arch}`);
    if (scanner === undefined) return undefined;
    const directory = cache ?? join(homedir(), ".cache", "keiko", "gitleaks");
    const archive = archiveOf(scanner, { cache: directory, cwd, run });
    folder = mkdtempSync(join(tmpdir(), "keiko-gitleaks-"));
    const program = process.platform === "win32" ? "gitleaks.exe" : "gitleaks";
    const unpack = ["-xf", archive, "-C", folder, program];
    must(run(tarProgram(cwd), unpack, { encoding: "utf8" }), "Unpacking Gitleaks");
    const { logOptions, attrSource } = scanner;
    const options = { base, cwd, folder, logOptions, attrSource, run };
    const found = scan(join(folder, program), options);
    return { ...found, ms: Date.now() - started };
  } catch (error) {
    return { code: 1, output: error.message, ms: Date.now() - started };
  } finally {
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  }
}
