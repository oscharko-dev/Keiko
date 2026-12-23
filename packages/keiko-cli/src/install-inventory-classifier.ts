// Classifies one folder a person chose (#3618), for the guided update (#3619) and repair (#3620).
//
// The folder is recognised by fixed files inside it, never by listing it: a Keiko checkout, an npm
// package root (in a project or under a global npm prefix), a project that has Keiko installed, a
// folder with Keiko commands (a Windows npm global prefix, a POSIX `<prefix>/bin` or
// `node_modules/.bin`), a POSIX npm global prefix, or a portable install root or its app folder.
// Keiko's package with no sign of how it was installed is `unknown-package`; anything else is
// `unrecognized`. The result has the inventory's entry shape plus the folder
// layout, whose label and next step replace the inventory's words for where an install was found.
// A path given here is a location to look at, never update or repair authority: the later tasks
// attest it themselves.

import { existsSync } from "node:fs";
import { isProductVersion } from "@oscharko-dev/keiko-contracts/runtime/version";
import {
  entryFor,
  newestComparableVersions,
  type InstallCandidate,
  type InstallInventoryContext,
  type InstallInventoryEntry,
  type InstallInventoryScope,
} from "./install-inventory.js";
import {
  createInstallReadFailureLog,
  type InstallReadFailure,
  type InstallReadFailureLog,
} from "./install-inventory-failures.js";
import {
  canonicalIdentity,
  checkoutCandidate,
  foldsCase,
  packageCandidate,
  pathApiFor,
} from "./install-inventory-package.js";
import {
  fileOrLinkProbe,
  hasProjectManifest,
  hasShim,
  isNodeModulesBin,
  isNpmCommandLink,
  packageRootForShimFolder,
  regularFileProbe,
} from "./install-inventory-path.js";
import { portableRootCandidate } from "./install-inventory-portable.js";
import {
  installFolderLabel,
  installFolderRecommendation,
  type InstallFolderLayout,
} from "./install-inventory-text.js";

interface ClassifiedFolder {
  readonly layout: InstallFolderLayout;
  readonly candidate: InstallCandidate;
}

function baseName(path: string, platform: NodeJS.Platform): string {
  const name = pathApiFor(platform).basename(path);
  return foldsCase(platform) ? name.toLowerCase() : name;
}

function isInstalledPackageRoot(folder: string, platform: NodeJS.Platform): boolean {
  const api = pathApiFor(platform);
  const scope = api.dirname(folder);
  return (
    baseName(folder, platform) === "keiko" &&
    baseName(scope, platform) === "@oscharko-dev" &&
    baseName(api.dirname(scope), platform) === "node_modules"
  );
}

// A POSIX npm global prefix: the package in `<prefix>/lib/node_modules` and its command in
// `<prefix>/bin`, npm's link into that package, which may dangle when the package is half-installed.
// A folder named `lib` or some other `bin/keiko` is no evidence, since projects and people use them.
function isPosixGlobalPrefix(
  prefix: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): boolean {
  return isNpmCommandLink(prefix, platform, readFailureLog);
}

// npm puts a global package in `<prefix>/lib/node_modules` on POSIX and in `<prefix>\node_modules`
// beside the shims on Windows, and a project's in `node_modules` beside the project's `package.json`.
// Without either sign the install type is unknown.
function installedPackageLayout(
  folder: string,
  platform: NodeJS.Platform,
  readFailureLog: InstallReadFailureLog,
): InstallFolderLayout | undefined {
  const api = pathApiFor(platform);
  const modulesParent = api.dirname(api.dirname(api.dirname(folder)));
  const globalPrefix =
    platform === "win32"
      ? hasShim(modulesParent, platform, regularFileProbe(readFailureLog))
      : baseName(modulesParent, platform) === "lib" &&
        isPosixGlobalPrefix(api.dirname(modulesParent), platform, readFailureLog);
  if (globalPrefix) return "global-package";
  return hasProjectManifest(modulesParent, platform, readFailureLog) ? "project" : undefined;
}

// Keiko's package without a sign of how it was installed, for example in a global npm folder whose
// commands are gone. Its own finding wins; otherwise the reason is `layout-unrecognized`.
function unknownPackage(root: string, context: InstallInventoryScope): ClassifiedFolder {
  const candidate = packageCandidate({ kind: "project-package", root, context });
  return classified("unknown-package", {
    ...candidate,
    finding: candidate.finding ?? "layout-unrecognized",
  });
}

function classified(layout: InstallFolderLayout, candidate: InstallCandidate): ClassifiedFolder {
  return { layout, candidate };
}

// The portable roots a folder can belong to: the folder itself, or, for its app folder, the root
// one level up (`<root>/app`) or four levels up (`<root>/.portable/generations/<sha>/app`).
function portableRootsFor(folder: string, platform: NodeJS.Platform): readonly string[] {
  const api = pathApiFor(platform);
  const parent = api.dirname(folder);
  return [folder, parent, api.dirname(api.dirname(api.dirname(parent)))];
}

// The folder a running portable Keiko reports is its app folder, so that folder is the portable
// install too, but only when the root's setup manifest names exactly this folder as its app.
function portableFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  const appIdentity = canonicalIdentity(folder, context);
  for (const [index, root] of portableRootsFor(folder, context.platform).entries()) {
    const candidate = portableRootCandidate(root, context, { kind: "portable-registration" });
    if (candidate !== undefined && (index === 0 || candidate.identity === appIdentity)) {
      return classified("portable", candidate);
    }
  }
  return undefined;
}

function checkoutFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  const candidate = checkoutCandidate(folder, context);
  return candidate === undefined ? undefined : classified("checkout", candidate);
}

function unrecognized(folder: string, context: InstallInventoryScope): ClassifiedFolder {
  return {
    layout: "unrecognized",
    candidate: {
      kind: "path-shim",
      version: undefined,
      location: folder,
      identity: canonicalIdentity(folder, context),
      finding: "layout-unrecognized",
    },
  };
}

// A folder with shims but without the npm package behind them is left to the next classifier. A
// chosen folder counts a dangling command link too: npm's POSIX command is a link into the package,
// and a half-installed package leaves it dangling. (A shell skips such a link, so the PATH scan
// does not count it.)
function shimFolder(folder: string, context: InstallInventoryScope): ClassifiedFolder | undefined {
  if (!hasShim(folder, context.platform, fileOrLinkProbe(context.readFailureLog))) return undefined;
  const root = packageRootForShimFolder(folder, context.platform, context.readFailureLog);
  if (root === undefined || !existsSync(root)) return undefined;
  const layout = isNodeModulesBin(folder, context.platform) ? "project" : "shim-folder";
  return classified(layout, packageCandidate({ kind: "path-shim", root, context }));
}

// On POSIX the npm global prefix the troubleshooting page names holds the package in
// `lib/node_modules` and the commands in `bin`; on Windows it is a shim folder.
function globalPrefixFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  if (context.platform === "win32") return undefined;
  const root = pathApiFor(context.platform).join(
    folder,
    "lib",
    "node_modules",
    "@oscharko-dev",
    "keiko",
  );
  if (!existsSync(root)) return undefined;
  // Without its command in `bin`, for example after an interrupted uninstall, it is no sure prefix,
  // unless `lib` is a project of its own, whose package says nothing about the folder above it.
  if (!isPosixGlobalPrefix(folder, context.platform, context.readFailureLog)) {
    const lib = pathApiFor(context.platform).join(folder, "lib");
    if (hasProjectManifest(lib, context.platform, context.readFailureLog)) return undefined;
    return unknownPackage(root, context);
  }
  return classified("global-package", packageCandidate({ kind: "project-package", root, context }));
}

function projectFolder(
  folder: string,
  context: InstallInventoryScope,
): ClassifiedFolder | undefined {
  const root = pathApiFor(context.platform).join(folder, "node_modules", "@oscharko-dev", "keiko");
  if (!existsSync(root)) return undefined;
  if (!hasProjectManifest(folder, context.platform, context.readFailureLog)) {
    return unknownPackage(root, context);
  }
  return classified("project", packageCandidate({ kind: "project-package", root, context }));
}

function classifyFolder(folder: string, context: InstallInventoryScope): ClassifiedFolder {
  if (isInstalledPackageRoot(folder, context.platform)) {
    const layout = installedPackageLayout(folder, context.platform, context.readFailureLog);
    if (layout === undefined) return unknownPackage(folder, context);
    return {
      layout,
      candidate: packageCandidate({ kind: "project-package", root: folder, context }),
    };
  }
  // The setup manifest is a more specific signal than a shim name, so a portable root, whose
  // launcher `Keiko.exe` looks like a shim on Windows, is recognised before a shim folder. A Windows
  // npm global prefix keeps its package in `node_modules` beside the shims, so a folder with shims
  // is a shim folder before it is a project.
  return (
    checkoutFolder(folder, context) ??
    portableFolder(folder, context) ??
    shimFolder(folder, context) ??
    globalPrefixFolder(folder, context) ??
    projectFolder(folder, context) ??
    unrecognized(folder, context)
  );
}

// The folder's entry with the layout's label and next step, and the places that could not be read.
export type InstallFolderClassification = InstallInventoryEntry & {
  readonly layout: InstallFolderLayout;
  readonly readFailures: readonly InstallReadFailure[];
};

/**
 * Classifies the Keiko install in `folder`. Freshness is judged against `referenceVersion`
 * (by default the running Keiko's version) and the folder's own version, by the inventory's rule: a
 * release is compared with releases only, so a release is `stale` only when the reference is a
 * newer release, and a prerelease is `stale` when the reference is any newer version. A reference
 * that is not a product version leaves freshness unknown (`version-unreadable`).
 */
export function classifyInstallFolder(
  folder: string,
  context: InstallInventoryContext,
  referenceVersion: string = context.runningVersion,
): InstallFolderClassification {
  const scope: InstallInventoryScope = {
    ...context,
    readFailureLog: createInstallReadFailureLog(),
  };
  const { layout, candidate } = classifyFolder(
    pathApiFor(context.platform).resolve(context.cwd, folder),
    scope,
  );
  const reference: InstallCandidate = {
    kind: "running-entry",
    version: referenceVersion,
    location: undefined,
    identity: undefined,
    finding: undefined,
  };
  const newest = isProductVersion(referenceVersion)
    ? newestComparableVersions([candidate, reference])
    : { newest: undefined, newestRelease: undefined };
  const entry = entryFor(candidate, newest);
  return {
    ...entry,
    label: installFolderLabel(layout),
    recommendation: installFolderRecommendation(layout, entry.kind, entry.reason),
    layout,
    readFailures: scope.readFailureLog.failures(),
  };
}
