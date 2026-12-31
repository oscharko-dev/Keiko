// Shared, bounded readers for the install inventory (#3618): one npm package root at a time.
//
// Inspect the package's bounded manifest and the built layout from `install-layout.ts`. A source
// checkout also needs its `packages/keiko-cli/package.json` workspace marker. A damaged manifest is a
// finding with a reason code, never an exception. The manifest's name is read only to compare it
// with Keiko's own package name; it is never shown or logged.

import { realpathSync, statSync, type Stats } from "node:fs";
import { readBoundedRegularFile } from "./small-state-file.js";
import { posix, win32 } from "node:path";
import { parsePackageManifestJson } from "./package-manifest-json.js";
import { isProductVersion } from "@oscharko-dev/keiko-contracts/runtime/version";
import { hasBuiltKeikoLayout } from "./install-layout.js";
import type {
  InstallCandidate,
  InstallInventoryKind,
  InstallInventoryScope,
  PathRole,
} from "./install-inventory.js";
import type { InstallReadFailureLog } from "./install-inventory-failures.js";
import { nodeSupportOf } from "./node-support.js";
import { PACKAGE_NAME } from "./portable-shared.js";

// A Keiko manifest is tens of kilobytes; anything near this bound is not one.
export const MAX_PACKAGE_MANIFEST_BYTES = 1 << 20;

export type PackageManifest =
  | { readonly kind: "absent" }
  | { readonly kind: "damaged" }
  | { readonly kind: "unreadable" }
  | {
      readonly kind: "readable";
      readonly name: string | undefined;
      readonly version: string | undefined;
      readonly enginesNode: string | undefined;
    };

type PathApi = typeof posix;

export function pathApiFor(platform: NodeJS.Platform): PathApi {
  return platform === "win32" ? win32 : posix;
}

// Windows and macOS file systems fold case by default; Linux does not.
export function foldsCase(platform: NodeJS.Platform): boolean {
  return platform === "win32" || platform === "darwin";
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function enginesNodeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return optionalString((value as { readonly node?: unknown }).node);
}

// Throws a SyntaxError on text that is not JSON; the reader records it as damage.
function parseManifest(text: string): PackageManifest {
  const parsed: unknown = parsePackageManifestJson(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { kind: "damaged" };
  }
  const record = parsed as Readonly<Record<string, unknown>>;
  return {
    kind: "readable",
    name: optionalString(record.name),
    // Only a product version is kept: the field is hostile input and the terminal prints it.
    version: isProductVersion(record.version) ? record.version : undefined,
    enginesNode: enginesNodeOf(record.engines),
  };
}

export function readPackageManifest(
  root: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): PackageManifest {
  const file = pathApiFor(platform).join(root, "package.json");
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat === undefined) return { kind: "absent" };
    if (!stat.isFile() || stat.size > MAX_PACKAGE_MANIFEST_BYTES) return { kind: "damaged" };
    const text = readBoundedRegularFile(file, MAX_PACKAGE_MANIFEST_BYTES);
    return text === undefined ? { kind: "damaged" } : parseManifest(text);
  } catch (error) {
    readFailureLog.record("package-manifest", error, file);
    return { kind: error instanceof SyntaxError ? "damaged" : "unreadable" };
  }
}

// The real path of an existing entry (links resolved), or the path as given.
export function realPathOrSelf(
  path: string,
  readFailureLog: InstallReadFailureLog,
  resolveRealPath: (path: string) => string = realpathSync,
): string {
  try {
    return resolveRealPath(path);
  } catch (error) {
    // An entry that exists but cannot be resolved keeps its own spelling.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") readFailureLog.record("real-path", error, path);
    return path;
  }
}

// Which install a path belongs to, independent of how it is spelled: the real path where it can
// be resolved, case-folded where the file system folds case.
export function canonicalIdentity(path: string, scope: InstallInventoryScope): string {
  const real = realPathOrSelf(path, scope.readFailureLog);
  return foldsCase(scope.platform) ? real.toLowerCase() : real;
}

type InventoryPathProbe =
  { readonly kind: "present"; readonly stat: Stats } | { readonly kind: "absent" | "unreadable" };

/** A permission or I/O failure is kept distinct from an absent path. */
export function probeInventoryPath(path: string, log: InstallReadFailureLog): InventoryPathProbe {
  try {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat === undefined ? { kind: "absent" } : { kind: "present", stat };
  } catch (error) {
    log.record("folder-stat", error, path);
    return { kind: "unreadable" };
  }
}

export function isExistingDirectory(path: string, readFailureLog: InstallReadFailureLog): boolean {
  const probe = probeInventoryPath(path, readFailureLog);
  return probe.kind === "present" && probe.stat.isDirectory();
}

interface PackageCandidateOptions {
  readonly kind: InstallInventoryKind;
  readonly root: string;
  readonly context: InstallInventoryScope;
  readonly pathRole?: PathRole | undefined;
}

// A build folder we may not look into is not a missing build.
export function missingLayoutFinding(
  root: string,
  context: InstallInventoryScope,
): "version-unreadable" | "install-incomplete" {
  const api = pathApiFor(context.platform);
  const unreadable = [
    ["cli", "index.js"],
    ["ui", "static", "index.html"],
  ].some(
    (file) =>
      probeInventoryPath(api.join(root, "dist", ...file), context.readFailureLog).kind ===
      "unreadable",
  );
  return unreadable ? "version-unreadable" : "install-incomplete";
}

function manifestFinding(
  manifest: PackageManifest,
  root: string,
  context: InstallInventoryScope,
): InstallCandidate["finding"] {
  if (manifest.kind === "absent") return "install-incomplete";
  if (manifest.kind === "damaged") return "package-json-damaged";
  if (manifest.kind === "unreadable") return "version-unreadable";
  // Only a name that is there and differs is evidence of another program: the root already sits
  // where npm puts Keiko's own package.
  if (manifest.name !== undefined && manifest.name !== PACKAGE_NAME) return "package-name-mismatch";
  if (!hasBuiltKeikoLayout(root)) return missingLayoutFinding(root, context);
  if (nodeSupportOf(context.nodeVersion, manifest.enginesNode) === "unsupported") {
    return "node-engine-mismatch";
  }
  return undefined;
}

// A Keiko source checkout, built: Keiko's package.json, the built layout, and the workspace
// sources the npm package does not ship. Without that last one, an unpacked package or a portable
// app folder, which hold the same package.json and build, would read as a checkout.
export function checkoutCandidate(
  folder: string,
  context: InstallInventoryScope,
): InstallCandidate | undefined {
  const manifest = readPackageManifest(folder, context.platform, context.readFailureLog);
  if (manifest.kind !== "readable" || manifest.name !== PACKAGE_NAME) return undefined;
  // A build that cannot be looked at stays in the report; a build that is not there is no install.
  if (
    !hasBuiltKeikoLayout(folder) &&
    missingLayoutFinding(folder, context) !== "version-unreadable"
  )
    return undefined;
  const workspaceManifest = pathApiFor(context.platform).join(
    folder,
    "packages",
    "keiko-cli",
    "package.json",
  );
  if (probeInventoryPath(workspaceManifest, context.readFailureLog).kind !== "present")
    return undefined;
  return packageCandidate({ kind: "project-build", root: folder, context });
}

// One npm package root (a project install, a global install, a checkout) as an inventory
// candidate. The caller has already decided the root is where a Keiko install should be.
export function packageCandidate(options: PackageCandidateOptions): InstallCandidate {
  const { kind, root, context } = options;
  const manifest = readPackageManifest(root, context.platform, context.readFailureLog);
  return {
    kind,
    version: manifest.kind === "readable" ? manifest.version : undefined,
    location: root,
    identity: canonicalIdentity(root, context),
    finding: manifestFinding(manifest, root, context),
    pathRole: options.pathRole,
  };
}

// The package root of an entry that npm laid out as `<root>/dist/cli/index.js`, or undefined.
export function packageRootOfCliEntry(
  entry: string,
  platform: NodeJS.Platform,
): string | undefined {
  const api = pathApiFor(platform);
  const cliDir = api.dirname(entry);
  const distDir = api.dirname(cliDir);
  const sameName = (left: string, right: string): boolean =>
    foldsCase(platform) ? left.toLowerCase() === right : left === right;
  if (!sameName(api.basename(entry), "index.js")) return undefined;
  if (!sameName(api.basename(cliDir), "cli") || !sameName(api.basename(distDir), "dist")) {
    return undefined;
  }
  return api.dirname(distDir);
}
