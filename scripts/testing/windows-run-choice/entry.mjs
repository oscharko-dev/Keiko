import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  mkdirSync,
  openSync,
  closeSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { URL, fileURLToPath } from "node:url";
import { inspectHost, validateHost } from "./host.mjs";
import { isMainModule } from "../../lib/is-main-module.mjs";

const checkout = fileURLToPath(new URL("../../../", import.meta.url));
function git(...args) {
  return execFileSync(
    "git",
    ["-c", "safe.directory=" + checkout.replaceAll("\\", "/").replace(/\/$/u, ""), ...args],
    { cwd: checkout, encoding: "utf8" },
  ).trim();
}

function build(folder, env) {
  const npm =
    process.env.npm_execpath ?? join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  const steps = [
    ["ci"],
    ["run", "check:runtime-toolchain"],
    ["run", "provision:usearch"],
    ["run", "provision:ripgrep"],
    ["run", "build"],
    ["run", "prepare:bin"],
    ["run", "build:ui"],
  ];
  for (const args of steps) {
    console.log("Kit:", args.at(-1));
    execFileSync(process.execPath, [npm, ...args], { cwd: folder, env, stdio: "inherit" });
  }
}

// The receipt keeps why a run ended, from a closed set: a foreign message can carry paths.
const CAUSES = new Set([
  "account",
  "shell",
  "default-policy",
  "company-policy",
  "missing Users token",
  "pwsh installed, select --pwsh7",
  "source identity",
  "incomplete",
  "matrix did not finish",
  "missing results",
]);
export function failureCause(error) {
  if (CAUSES.has(error?.message)) return error.message;
  if (/^E[A-Z0-9_]+$/u.test(error?.code ?? "")) return error.code;
  if (Number.isInteger(error?.status)) return `exit-${error.status}`;
  return "unclassified";
}

function requireOptions(profile, lane, destination, flags) {
  if (
    !destination ||
    !["Undefined", "AllSigned"].includes(profile) ||
    !["plain", "helper", "ripgrep", "upgrade"].includes(lane)
  )
    throw new Error("expected profile, case and receipt");
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("Windows x64 only");
  if (flags.some((key) => !["--allow-unelevated-admin", "--pwsh7"].includes(key)))
    throw new Error("unknown flag");
}

function prepare(work, meta) {
  const { head, tree } = meta;
  const archive = join(work, "product.tar");
  const directory = join(work, "source");
  mkdirSync(directory);
  meta.stage = "checkout";
  git("archive", "--format=tar", "--output", archive, head);
  const tar = join(process.env.SystemRoot, "System32", "tar.exe");
  execFileSync(tar, ["-xf", archive, "-C", directory]);
  const env = {
    ...process.env,
    KEIKO_OS_KEYCHAIN: "off",
    CI: "true",
    NEXT_TELEMETRY_DISABLED: "1",
    GIT_CONFIG_GLOBAL: join(work, "qualification.gitconfig"),
    npm_config_userconfig: join(work, "empty.npmrc"),
    npm_config_cache: join(work, "cache"),
    CW38_COMMIT: head,
    CW38_TREE: tree,
  };
  writeFileSync(env.GIT_CONFIG_GLOBAL, "");
  writeFileSync(env.npm_config_userconfig, "");
  meta.stage = "build";
  build(directory, env);
  meta.stage = "cases";
  const file = join(work, "receipt.json");
  return { directory, env, file };
}

function runCases({ directory, env, file }, meta, receipt, flags) {
  const { head, tree, profile, lane } = meta;
  const result = spawnSync(
    process.execPath,
    ["scripts/testing/windows-run-choice/matrix.mjs", profile, lane, file, ...flags],
    { cwd: directory, env, stdio: "inherit" },
  );
  if (meta.stage === "cases" && existsSync(file)) {
    const observed = JSON.parse(readFileSync(file, "utf8"));
    if (observed.head !== head || observed.tree !== tree) throw new Error("source identity");
    if (result.status !== 0) observed.complete = false;
    writeFileSync(receipt, JSON.stringify(observed, null, 2));
    meta.written = true;
    if (!observed.complete) throw new Error("incomplete");
  }
  if (result.status !== 0) throw new Error("matrix did not finish");
  if (!meta.written) throw new Error("missing results");
}

export function start([profile, lane, destination, ...flags]) {
  requireOptions(profile, lane, destination, flags);
  const receipt = resolve(destination);
  const head = git("rev-parse", "HEAD");
  const tree = git("rev-parse", "HEAD^{tree}");
  const meta = {
    head,
    tree,
    profile,
    lane,
    adminOptIn: flags.includes("--allow-unelevated-admin"),
    complete: false,
    stage: "host",
    actual: "not run",
  };
  closeSync(openSync(receipt, "wx"));
  const work = mkdtempSync(join(realpathSync(tmpdir()), "kw38-"));
  try {
    meta.host = inspectHost(
      flags.includes("--allow-unelevated-admin"),
      flags.includes("--pwsh7") ? 7 : 5,
    );
    validateHost(meta.host, profile);
    runCases(prepare(work, meta), meta, receipt, flags);
  } catch (error) {
    meta.cause = failureCause(error);
    if (!meta.written) writeFileSync(receipt, JSON.stringify(meta, null, 2));
    console.error("Qualification incomplete at " + meta.stage);
    process.exitCode = 1;
    console.error("Retained private build files:", work);
    return;
  }
  rmSync(work, { force: true, recursive: true });
}
if (isMainModule(import.meta.url)) start(process.argv.slice(2));
