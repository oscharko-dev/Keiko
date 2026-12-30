// Cross-package version consistency gate (Epic #423 issue #433).
//
// Asserts:
//   1. Every workspace package (packages/*/package.json) reports the same version as the
//      root package.json's "version" field (the 0.2.0 baseline finalised in #427).
//   2. The KEIKO_PRODUCT_VERSION constant in @oscharko-dev/keiko-contracts/src/version.ts
//      matches that same root version.
//   3. Every exported KEIKO_*_VERSION package/product constant under packages/*/src matches that
//      package's package.json version. Schema/event versions use non-KEIKO names and stay separate.
//   4. Issue #426's removed shim/duplicate paths stay removed: src/sdk/** and the local
//      _sdk-version.ts mirrors under packages/keiko-cli/src and packages/keiko-server/src.
//   5. packages/keiko-sdk/src/index.ts directly re-exports KEIKO_PRODUCT_VERSION as SDK_VERSION.
//   6. package-lock.json's root and workspace entries, and every dependency pin one workspace
//      package holds on another, carry that same version. The 1.0.0 cut was written by hand and
//      left the lockfile's 26 workspace entries at 0.3.17 while every manifest said 1.0.0; nothing
//      here noticed until Socket diffed the next version's pull request. scripts/set-version.mjs
//      is the command that moves all of it at once.
//
// Runs in the prepack chain after the build steps. This validates the source/build inputs the
// publish path depends on; tarball contents are separately enforced by check:package-surface and
// the install/runtime smoke gates.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonFile } from "./lib/json.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const APPROVED_ROOT_SRC_FILES = ["src/cli/index.ts", "src/index.ts"];
const APPROVED_ROOT_SRC_SHA256 = new Map([
  // The verification list pins the same 73 names and leaves the workspace audit alias in place
  // (#5002). The root surface contract checks both runtime and declaration exports independently.
  ["src/index.ts", "8b47a76ab5fc532a719056ca22a3947ce9ad7837c227026e0183c8dab92162ff"],
  // The bin facade owns installation-dependent paths and the final process disposition. It binds
  // those paths to the executing package through the CLI's tested normalization/evidence helper,
  // and its natural exit lets late detached-helper security events finish their activity-log
  // drain. Only the `ui` server command, whose teardown is complete there, ends a process that a
  // child's inherited pipe would keep alive (#4944). It dispatches through the CLI's state-folder
  // check, so no command reads a `.keiko` that Keiko does not recognise before the person confirms it.
  // The hash is re-pinned to this reviewed content; the next unreviewed edit still fails.
  ["src/cli/index.ts", "7ca9816e0062c316443b945d2cab47219fd35564fe6e7b2ce13f5aae16c045b9"],
]);

function listFilesRecursively(rootDir, prefix = "") {
  const dirPath = join(rootDir, prefix);
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  const files = [];
  for (const entry of entries) {
    const relativePath = prefix === "" ? entry.name : join(prefix, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursively(rootDir, relativePath));
      continue;
    }
    if (entry.isFile()) {
      files.push(relativePath.replaceAll("\\", "/"));
    }
  }
  return files;
}

function shouldSkipSourceDir(name) {
  return name === "dist" || name === "node_modules" || name === "__tests__";
}

function isCheckableSourceFile(relativePath) {
  return (
    relativePath.endsWith(".ts") &&
    !relativePath.endsWith(".test.ts") &&
    !relativePath.endsWith(".spec.ts")
  );
}

function listSourceFilesRecursively(rootDir, prefix = "") {
  const dirPath = join(rootDir, prefix);
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  const files = [];
  for (const entry of entries) {
    const relativePath = prefix === "" ? entry.name : join(prefix, entry.name);
    if (entry.isDirectory()) {
      if (shouldSkipSourceDir(entry.name)) continue;
      files.push(...listSourceFilesRecursively(rootDir, relativePath));
      continue;
    }
    if (entry.isFile() && isCheckableSourceFile(relativePath)) {
      files.push(relativePath.replaceAll("\\", "/"));
    }
  }
  return files;
}

function sha256(relativePath) {
  return createHash("sha256")
    .update(readFileSync(join(repoRoot, relativePath), "utf8").replaceAll("\r\n", "\n"))
    .digest("hex");
}

function fail(message) {
  failures.push(message);
}

const rootManifest = readJsonFile(join(repoRoot, "package.json"));
const expected = rootManifest.version;
if (typeof expected !== "string" || expected.length === 0) {
  console.error("version-consistency: root package.json has no version field.");
  process.exit(1);
}

const packagesDir = join(repoRoot, "packages");
const workspaceManifests = [];
for (const name of readdirSync(packagesDir)) {
  const pkgDir = join(packagesDir, name);
  if (!statSync(pkgDir).isDirectory()) continue;
  const manifestPath = join(pkgDir, "package.json");
  let manifest;
  try {
    manifest = readJsonFile(manifestPath);
  } catch {
    continue;
  }
  workspaceManifests.push({ dir: name, label: `${name}/package.json`, manifest });
  if (manifest.version !== expected) {
    fail(`${name}: version ${manifest.version} does not match root ${expected}`);
  }
  const packageSourceDir = join(pkgDir, "src");
  if (!existsSync(packageSourceDir)) continue;
  for (const relativePath of listSourceFilesRecursively(packageSourceDir)) {
    const sourcePath = join(packageSourceDir, relativePath);
    const source = readFileSync(sourcePath, "utf8");
    const versionConstantRegex =
      /export\s+const\s+(KEIKO_PRODUCT_VERSION|KEIKO_[A-Z0-9_]*_VERSION)\s*=\s*"([^"]+)"\s+as\s+const/g;
    for (const match of source.matchAll(versionConstantRegex)) {
      const [, constantName, actualVersion] = match;
      if (actualVersion !== manifest.version) {
        fail(
          `${name}: ${constantName} in src/${relativePath} is ${actualVersion}, ` +
            `but package.json is ${manifest.version}`,
        );
      }
    }
  }
}

const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const workspaceNames = new Set(workspaceManifests.map(({ manifest }) => manifest.name));

function checkWorkspacePins(label, manifest) {
  for (const field of DEPENDENCY_FIELDS) {
    for (const [dependency, pin] of Object.entries(manifest[field] ?? {})) {
      if (workspaceNames.has(dependency) && pin !== expected) {
        fail(`${label}: dependency ${dependency} is pinned to ${pin}, but root is ${expected}`);
      }
    }
  }
}

checkWorkspacePins("package.json", rootManifest);
for (const { label, manifest } of workspaceManifests) checkWorkspacePins(label, manifest);

const lockPath = join(repoRoot, "package-lock.json");
if (!existsSync(lockPath)) {
  fail("package-lock.json is missing.");
} else {
  const lock = readJsonFile(lockPath);
  const lockRootVersion = lock.packages?.[""]?.version;
  if (lockRootVersion !== expected) {
    fail(`package-lock.json: root entry is ${lockRootVersion}, but root is ${expected}`);
  }
  // A workspace the lockfile does not list at all was never refreshed; the loop below could not see it.
  for (const { dir } of workspaceManifests) {
    if (!Object.hasOwn(lock.packages ?? {}, `packages/${dir}`)) {
      fail(`package-lock.json: packages/${dir} has no entry, so the lockfile was not refreshed`);
    }
  }
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (!path.startsWith("packages/") || path.includes("/node_modules/")) continue;
    if (entry.version !== expected) {
      fail(`package-lock.json: ${path} is ${entry.version}, but root is ${expected}`);
    }
  }
}

const contractsVersion = readFileSync(
  join(repoRoot, "packages", "keiko-contracts", "src", "version.ts"),
  "utf8",
);
const constMatch = /KEIKO_PRODUCT_VERSION\s*=\s*"([^"]+)"\s+as\s+const/.exec(contractsVersion);
if (constMatch === null) {
  fail("keiko-contracts: KEIKO_PRODUCT_VERSION constant not found in src/version.ts");
} else if (constMatch[1] !== expected) {
  fail(`keiko-contracts KEIKO_PRODUCT_VERSION ${constMatch[1]} does not match root ${expected}`);
}

const REMOVED_PATHS = [
  "src/sdk",
  "packages/keiko-cli/src/_sdk-version.ts",
  "packages/keiko-server/src/_sdk-version.ts",
];

for (const target of REMOVED_PATHS) {
  if (existsSync(join(repoRoot, target))) {
    fail(`${target}: legacy Issue #426 path still exists.`);
  }
}

const rootSrcFiles = listFilesRecursively(join(repoRoot, "src")).map(
  (relativePath) => `src/${relativePath}`,
);
if (JSON.stringify(rootSrcFiles) !== JSON.stringify(APPROVED_ROOT_SRC_FILES)) {
  fail(
    `root src/ must stay minimal: expected ${APPROVED_ROOT_SRC_FILES.join(", ")} but found ${rootSrcFiles.join(", ")}`,
  );
}

for (const [relativePath, approvedHash] of APPROVED_ROOT_SRC_SHA256) {
  const actualHash = sha256(relativePath);
  if (actualHash !== approvedHash) {
    fail(`${relativePath}: root facade drifted beyond the approved minimal facade.`);
  }
}

const sdkIndexPath = join(repoRoot, "packages", "keiko-sdk", "src", "index.ts");
const sdkIndex = readFileSync(sdkIndexPath, "utf8");
if (
  !/^import\s+\{\s*KEIKO_PRODUCT_VERSION\s*\}\s+from\s+"@oscharko-dev\/keiko-contracts\/runtime\/version";$/m.test(
    sdkIndex,
  )
) {
  fail(
    "packages/keiko-sdk/src/index.ts: missing KEIKO_PRODUCT_VERSION import from " +
      "@oscharko-dev/keiko-contracts/runtime/version.",
  );
}
if (
  !/^export\s+const\s+SDK_VERSION(?:\s*:\s*string)?\s*=\s*KEIKO_PRODUCT_VERSION;$/m.test(sdkIndex)
) {
  fail(
    "packages/keiko-sdk/src/index.ts: SDK_VERSION does not directly re-export " +
      "KEIKO_PRODUCT_VERSION.",
  );
}

if (failures.length > 0) {
  console.error("version-consistency: FAIL");
  for (const message of failures) {
    console.error(`  - ${message}`);
  }
  process.exit(1);
}

console.log(
  `version-consistency: PASS — every workspace package, pin, lockfile entry and exported KEIKO_*_VERSION constant reports ${expected}.`,
);
