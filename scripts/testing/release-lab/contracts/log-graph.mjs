import { execFileSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { checkWorkspacePackageGraph } from "../../../check-package-graph.mjs";
import { resolveHostExecutable } from "../../../lib/host-executable.mjs";

const root = resolve(import.meta.dirname, "../../../..");
const packages = ["activity-log", "contracts", "mcp", "security"];
const directory = (name) => "packages/keiko-" + name;

function read(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

export function logDependencies(name) {
  return Object.keys(read(join(root, directory(name), "package.json")).dependencies).sort();
}

function graphFixture(target) {
  copyFileSync(join(root, "package.json"), join(target, "package.json"));
  const references = [];
  for (const name of packages) {
    const path = directory(name);
    references.push({ path });
    mkdirSync(join(target, path), { recursive: true });
    for (const file of ["package.json", "tsconfig.json"])
      copyFileSync(join(root, path, file), join(target, path, file));
  }
  writeFileSync(join(target, "tsconfig.packages.json"), JSON.stringify({ references }));
}

// Keep the TypeScript references and package dependencies in sync. The intended failure
// is specifically the illegal edge in the real ADR-0019 allowlist.
function addEdge(target, from, to) {
  const manifest = join(target, directory(from), "package.json");
  const config = join(target, directory(from), "tsconfig.json");
  const dependency = read(join(target, directory(to), "package.json"));
  const project = read(config);
  const owner = read(manifest);
  owner.dependencies[dependency.name] = dependency.version;
  project.references.push({ path: "../keiko-" + to + "/tsconfig.json" });
  writeFileSync(manifest, JSON.stringify(owner));
  writeFileSync(config, JSON.stringify(project));
}

export async function logGraph(mutation) {
  const target = mkdtempSync(join(tmpdir(), "keiko-log-graph-"));
  try {
    graphFixture(target);
    if (mutation === "owner-imports-domain") addEdge(target, "activity-log", "mcp");
    if (mutation === "domain-imports-owner") addEdge(target, "mcp", "activity-log");
    return await checkWorkspacePackageGraph(target);
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
}

const releaseVersions = ["1.1.9", "1.1.10"];
const versionInputs = [
  "scripts/set-version.mjs",
  "scripts/lib/set-version.mjs",
  "scripts/lib/host-executable.mjs",
  "scripts/lib/is-main-module.mjs",
  "scripts/lib/json.mjs",
  "scripts/lib/stable-version.mjs",
  "scripts/check-version-consistency.mjs",
  "scripts/generate-support-registry-history.mjs",
  "scripts/generate-support-code-inventory.mjs",
  "src/index.ts",
  "src/cli/index.ts",
  "packages/keiko-contracts/src/version.ts",
  "packages/keiko-sdk/src/index.ts",
];
const registryHistory =
  "packages/keiko-activity-log/src/reader/support-registry-history.generated.ts";
const generatedGate = "scripts/fix-gate-drift.mjs";
const generatedGateSource = "scripts/fix-gate-drift-source.mjs";
const codeInventory =
  "packages/keiko-activity-log/src/reader/support-code-inventory-data.generated.json";
const catalog = "docs/observability/op-catalog.generated.json";
const subprocessDeadlineMs = 15_000;

function put(target, path, text) {
  const file = join(target, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, "utf8");
}

function privateVersionEnv(target) {
  return {
    PATH: process.env.PATH,
    Path: process.env.Path,
    PATHEXT: process.env.PATHEXT,
    SystemRoot: process.env.SystemRoot,
    TMP: target,
    TEMP: target,
    TMPDIR: target,
    GIT_CONFIG_GLOBAL: join(target, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    npm_config_cache: join(target, "npm-cache"),
    npm_config_userconfig: join(target, "npmrc"),
    npm_config_globalconfig: join(target, "npm-globalrc"),
    npm_config_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    KEIKO_OS_KEYCHAIN: "off",
  };
}

function stageSupportInventoryRepair(target) {
  put(target, generatedGateSource, readFileSync(join(root, generatedGate), "utf8"));
  // The miniature repo supports the real inventory repair. The full command runs on the checkout.
  put(
    target,
    generatedGate,
    `import { DRIFT_REPAIRS, main } from "./fix-gate-drift-source.mjs";
const repairs = DRIFT_REPAIRS.filter(
  ({ script }) => script === "scripts/generate-support-code-inventory.mjs",
);
if (repairs.length !== 1) throw new Error("Missing unique support inventory repair");
process.exitCode = main({ repairs, checks: [] });
`,
  );
}

function versionFixture(target) {
  for (const path of versionInputs) put(target, path, readFileSync(join(root, path), "utf8"));
  stageSupportInventoryRepair(target);
  put(target, ".gitignore", "node_modules/\nnpm-cache/\n");
  const version = releaseVersions[0];
  const name = "keiko-release-fixture";
  put(
    target,
    "package.json",
    JSON.stringify({ name, version, private: true, type: "module", workspaces: ["packages/*"] }),
  );
  for (const workspace of ["activity-log", "contracts", "sdk"])
    put(
      target,
      directory(workspace) + "/package.json",
      JSON.stringify({ name: "@oscharko-dev/keiko-" + workspace, version, private: true }),
    );
  const require = createRequire(import.meta.url);
  const copy = { recursive: true, mode: constants.COPYFILE_FICLONE };
  for (const dependency of ["prettier", "typescript"]) {
    const installed = dirname(require.resolve(dependency + "/package.json"));
    cpSync(installed, join(target, "node_modules", dependency), copy);
  }
  const contractsBuild = join(directory("contracts"), "dist");
  cpSync(join(root, contractsBuild), join(target, contractsBuild), copy);
  put(target, registryHistory, "export const SUPPORT_RELEASE_REGISTRY_SNAPSHOTS = [] as const;\n");
}

function taggedCatalogs(target, env) {
  const executable = resolveHostExecutable("git");
  const git = (...args) =>
    execFileSync(executable, args, {
      cwd: target,
      env,
      encoding: "utf8",
      timeout: subprocessDeadlineMs,
    }).trim();
  git("init", "--quiet");
  git("config", "user.name", "Registry Fixture");
  git("config", "user.email", "registry-fixture@example.invalid");
  return releaseVersions.map((release, index) => {
    const catalogDigest = String(index + 1).repeat(64);
    const typedRegistry = {
      schemaVersion: 1,
      schemaDigest: "a".repeat(64),
      catalogDigest,
      operations: [],
      failureClassCoverage: { classes: [] },
    };
    put(target, catalog, JSON.stringify({ typedRegistry }));
    git("add", "--", catalog);
    git("commit", "--quiet", "-m", "Record release " + release);
    git("tag", "v" + release);
    return { release, catalogDigest, sourceCommit: git("rev-parse", "HEAD") };
  });
}

function omitRegistryGeneration(target) {
  const path = "scripts/lib/set-version.mjs";
  const source = readFileSync(join(target, path), "utf8");
  const step =
    / {2}runStep\(spawn, root, "the support registry history", "node", \[\s*"scripts\/generate-support-registry-history\.mjs",\s*\]\);\r?\n/gu;
  if ([...source.matchAll(step)].length !== 1)
    throw new Error("Missing unique registry generation step");
  put(target, path, source.replace(step, ""));
}

export async function versionedRegistryHistory(omitGeneration = false) {
  const target = mkdtempSync(join(tmpdir(), "keiko-registry-bump-"));
  try {
    versionFixture(target);
    const env = privateVersionEnv(target);
    const expected = taggedCatalogs(target, env);
    if (omitGeneration) omitRegistryGeneration(target);
    const stdout = execFileSync(process.execPath, ["scripts/set-version.mjs", "1.1.11"], {
      cwd: target,
      env,
      encoding: "utf8",
      timeout: subprocessDeadlineMs,
    });
    if (!stdout.includes("set-version: 1.1.11 written"))
      throw new Error("Version command did not finish");
    if (!read(join(target, codeInventory)).modules.includes("keiko-contracts/version"))
      throw new Error("Version command did not refresh the support code inventory");
    const version = read(join(target, "package.json")).version;
    const historyUrl = pathToFileURL(join(target, registryHistory)).href;
    const { SUPPORT_RELEASE_REGISTRY_SNAPSHOTS: actual } = await import(historyUrl);
    return { version, expected, actual };
  } finally {
    rmSync(target, { recursive: true, force: true });
  }
}
